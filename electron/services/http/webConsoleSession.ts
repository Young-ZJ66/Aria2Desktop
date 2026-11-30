/**
 * 会话与配对：令牌换 HttpOnly Cookie、退出、一次性配对码。
 *
 * 为什么令牌原文不进页面：页面把令牌写进 localStorage 就等于给 XSS 送凭据。
 * 这里为每次登录创建独立的服务端会话，Cookie 只保存 `sessionId.HMAC(sessionId)`：
 * 多个浏览器/手机各持一条会话，登录不会互相顶掉；退出只吊销当前这一条。
 */
import crypto from 'node:crypto'
import type http from 'node:http'
import { getSettingsFresh, saveSettings } from '../../utils/settingsAccessor'
import {
  buildClearSessionCookie,
  buildSessionCookie,
  generatePairingCode,
  PAIRING_CODE_MAX_ATTEMPTS,
  PAIRING_CODE_TTL_MS,
  pairingCodeExpired,
  pairingCodeMatches,
  parseSessionCookie,
  resolveAuthFromSettings,
  SESSION_MAX_AGE_SECONDS,
  signSessionToken,
  verifySessionToken
} from '../../utils/webConsoleAuth'
import logger from 'electron-log'
import type { LoginLimiter } from './webConsoleRateLimit'
import type { WebConsoleSessionRecord } from './webConsoleTypes'

/** lastUsedAt 的写回节流：同一令牌 60 秒内只写一次盘 */
const LAST_USED_WRITE_INTERVAL_MS = 60_000
/** 单次失败统一延迟：抹平「令牌存在但错误」与「令牌根本不存在」的响应时间差 */
const LOGIN_FAILURE_DELAY_MS = 120
/** 单进程最多保留的会话数：防止不断登录把内存撑大 */
const MAX_SESSIONS = 100

/**
 * 会话模块需要的宿主状态。
 *
 * 字段仍挂在 WebConsoleServer 实例上（单测会直接设置 token 等字段），
 * 因此按结构取用实例，不另建状态对象。
 */
export interface SessionHost {
  token: string
  /** 当前是否以 HTTPS 监听（决定 Cookie 是否加 Secure） */
  tlsEnabled: boolean
  /** 显式信任反向代理时，X-Forwarded-Proto=https 也按安全上下文签发 Secure Cookie */
  trustProxy: boolean
  /**
   * 会话 Cookie 的签名密钥（D-14）。进程内随机生成、不落盘：
   * 重启后旧 Cookie 全部失效，换来的是浏览器侧永远拿不到令牌原文。
   */
  sessionSecret: Buffer
  /** 服务端会话表：key 为随机 sessionId，Cookie 里只带签名后的 id */
  sessions: Map<string, WebConsoleSessionRecord>
  /** 普通令牌登录的失败退避（按来源 IP） */
  loginLimiter: LoginLimiter
  /** 首次配对一次性码（D-14）：设置页生成，5 分钟有效、用后即焚、输错 5 次作废 */
  pairingCode: string
  pairingExpiresAt: number
  pairingFailures: number
  /** 上次为各令牌写 lastUsedAt 的时间（节流用） */
  lastUsedWrites: Map<string, number>
  sendJson(res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void
  record(ip: string, action: string, detail: string, success: boolean): void
  readBody(req: http.IncomingMessage): Promise<Record<string, unknown>>
  /** 退出登录时立刻关闭该会话对应的 SSE 长连接 */
  closeSessionStreams(sessionId: string): void
}

export interface PresentedCredential {
  /** 令牌原文（服务端会话从中取，不来自 Cookie） */
  token: string
  /** 命中的服务端会话 id；Bearer 客户端为 null */
  sessionId: string | null
}

export function isSessionCookieSecure(host: SessionHost, req?: http.IncomingMessage): boolean {
  if (host.tlsEnabled) return true
  if (!host.trustProxy || !req) return false
  // 只认第一个 X-Forwarded-Proto，且必须是 https；显式 trustProxy 才生效，避免伪造头
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase()
  return proto === 'https'
}

/** 清掉过期会话，并返回有效会话记录 */
export function getActiveSession(host: SessionHost, sessionId: string, now: number = Date.now()): WebConsoleSessionRecord | null {
  if (!sessionId) return null
  const record = host.sessions.get(sessionId)
  if (!record) return null
  if (!Number.isFinite(record.expiresAt) || record.expiresAt <= now) {
    host.sessions.delete(sessionId)
    return null
  }
  return record
}

/** SSE 复检用：会话是否仍然有效 */
export function isSessionActive(host: SessionHost, sessionId: string): boolean {
  return getActiveSession(host, sessionId) !== null
}

/** 为一次成功登录创建服务端会话，返回 Set-Cookie 值 */
function createSessionCookie(host: SessionHost, token: string, tokenId: string | null, scopes: string[], req: http.IncomingMessage): string {
  const now = Date.now()
  for (const [id, record] of host.sessions) {
    if (record.expiresAt <= now) host.sessions.delete(id)
  }
  if (host.sessions.size >= MAX_SESSIONS) {
    const oldest = [...host.sessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
    if (oldest) host.sessions.delete(oldest[0])
  }
  const id = crypto.randomBytes(24).toString('base64url')
  host.sessions.set(id, {
    id,
    token,
    tokenId,
    scopes: [...scopes],
    createdAt: now,
    expiresAt: now + SESSION_MAX_AGE_SECONDS * 1000
  })
  const value = id + '.' + signSessionToken(host.sessionSecret, id)
  return buildSessionCookie(value, { secure: isSessionCookieSecure(host, req) })
}

/** 从 Cookie 解析会话 id，并验证签名；返回 null 表示 Cookie 无效 */
function readCookieSessionId(host: SessionHost, cookieValue: string): string | null {
  const dot = cookieValue.lastIndexOf('.')
  if (dot <= 0 || dot >= cookieValue.length - 1) return null
  const id = cookieValue.slice(0, dot)
  const signature = cookieValue.slice(dot + 1)
  return verifySessionToken(host.sessionSecret, id, signature) ? id : null
}

/** 取请求携带的凭据：优先 Authorization: Bearer，其次服务端会话 Cookie */
export function presentedCredential(host: SessionHost, req: http.IncomingMessage): PresentedCredential {
  const header = String(req.headers.authorization || '')
  if (header.startsWith('Bearer ')) return { token: header.slice(7), sessionId: null }
  const parsed = parseSessionCookie(req.headers.cookie)
  if (!parsed.value || parsed.malformed) return { token: '', sessionId: null }
  const id = readCookieSessionId(host, parsed.value)
  if (!id) return { token: '', sessionId: null }
  const record = getActiveSession(host, id)
  return record ? { token: record.token, sessionId: id } : { token: '', sessionId: null }
}

/** 兼容旧调用：只返回令牌原文 */
export function presentedSessionToken(host: SessionHost, req: http.IncomingMessage): string {
  return presentedCredential(host, req).token
}

/** 吊销当前 Cookie 对应的会话（只影响这一条） */
function revokePresentedSession(host: SessionHost, sessionId: string): void {
  host.sessions.delete(sessionId)
  host.closeSessionStreams(sessionId)
}

/** 普通登录失败：记录并固定延迟，避免时序侧信道枚举令牌 */
async function failLogin(host: SessionHost, ip: string, action: string): Promise<void> {
  host.loginLimiter.recordFailure(ip)
  host.record(ip, action, '/api/session', false)
  await new Promise<void>((resolve) => setTimeout(resolve, LOGIN_FAILURE_DELAY_MS))
}

/**
 * 会话接口（D-14）：POST /api/session 用令牌换 HttpOnly Cookie，DELETE 退出。
 * @returns 是否已经处理完（true 表示路由层不必继续）
 */
export async function handleConsoleSession(
  host: SessionHost,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ip: string
): Promise<boolean> {
  if (req.method === 'DELETE') {
    const credential = presentedCredential(host, req)
    if (!credential.token) {
      host.record(ip, 'auth', '/api/session', false)
      host.sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      return true
    }
    const bearer = String(req.headers.authorization || '').startsWith('Bearer ')
    if (bearer) {
      // Bearer 是无状态令牌，没有服务端会话可吊销；仍要求令牌有效，避免匿名清 Cookie
      if (!resolveAuthFromSettings(getSettingsFresh(), credential.token)) {
        host.record(ip, 'auth', '/api/session', false)
        host.sendJson(res, 401, { ok: false, error: 'Unauthorized' })
        return true
      }
    } else if (!credential.sessionId) {
      host.record(ip, 'auth', '/api/session', false)
      host.sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      return true
    } else {
      revokePresentedSession(host, credential.sessionId)
    }
    host.sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearSessionCookie({ secure: isSessionCookieSecure(host, req) }) })
    host.record(ip, 'logout', '/api/session', true)
    return true
  }
  if (req.method !== 'POST') return false
  let body: Record<string, unknown>
  try {
    body = await host.readBody(req)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = message === 'Request body too large' ? 413 : 400
    host.sendJson(res, status, { ok: false, error: message, code: status === 413 ? 'request_body_too_large' : 'invalid_json' })
    return true
  }
  const presented = typeof body.token === 'string' ? body.token.trim() : ''
  const pairingInput = typeof body.pairingCode === 'string' ? body.pairingCode.trim() : ''

  // 首次配对：没有令牌时用一次性码换会话（D-14）。配对码只授予 admin 的会话，
  // 但本身不落盘、不可复用，且独立限制 5 次尝试。
  if (!presented && pairingInput) {
    if (!host.token || !consumePairingCodeValue(host, pairingInput)) {
      host.record(ip, 'pair', '/api/session', false)
      host.sendJson(res, 401, { ok: false, error: 'Unauthorized' })
      return true
    }
    const cookie = createSessionCookie(host, host.token, null, ['admin'], req)
    host.sendJson(res, 200, { ok: true, scopes: ['admin'] }, { 'Set-Cookie': cookie })
    host.record(ip, 'pair', '/api/session', true)
    return true
  }

  const limit = host.loginLimiter.check(ip)
  if (!limit.allowed) {
    const retryAfter = Math.max(1, Math.ceil(limit.retryAfterMs / 1000))
    host.record(ip, 'auth', '/api/session 登录尝试过于频繁', false)
    host.sendJson(res, 429, { ok: false, error: 'rate_limited', code: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
    return true
  }

  const auth = resolveAuthFromSettings(getSettingsFresh(), presented)
  if (!auth) {
    await failLogin(host, ip, 'auth')
    host.sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    return true
  }
  host.loginLimiter.recordSuccess(ip)
  if (auth.tokenId) touchTokenLastUsed(host, auth.tokenId)
  const cookie = createSessionCookie(host, presented, auth.tokenId, auth.scopes, req)
  host.sendJson(res, 200, { ok: true, scopes: auth.scopes }, { 'Set-Cookie': cookie })
  host.record(ip, 'login', '/api/session', true)
  return true
}

/** 记录令牌最近使用时间（节流写盘）。只改 tokens 里对应条目的 lastUsedAt，不动其他字段。 */
export function touchTokenLastUsed(host: SessionHost, tokenId: string): void {
  const now = Date.now()
  const last = host.lastUsedWrites.get(tokenId) ?? 0
  if (now - last < LAST_USED_WRITE_INTERVAL_MS) return
  host.lastUsedWrites.set(tokenId, now)
  try {
    const settings = getSettingsFresh()
    const config = settings.webConsole ?? {}
    const tokens = Array.isArray(config.tokens) ? config.tokens : []
    const index = tokens.findIndex(entry => entry.id === tokenId)
    if (index < 0) return
    const nextTokens = tokens.map((entry, i) => i === index ? { ...entry, lastUsedAt: new Date(now).toISOString() } : entry)
    saveSettings({ ...settings, webConsole: { ...config, tokens: nextTokens } })
  } catch (error) {
    logger.warn('[WebConsole] Failed to update token lastUsedAt:', error)
  }
}

/** 生成首次配对一次性码（D-14）。 */
export function createPairingCodeValue(host: SessionHost): { code: string; expiresAt: number } {
  host.pairingCode = generatePairingCode()
  host.pairingExpiresAt = Date.now() + PAIRING_CODE_TTL_MS
  host.pairingFailures = 0
  return { code: host.pairingCode, expiresAt: host.pairingExpiresAt }
}

/** 当前是否有可用的配对码（未生成或过期都返回 false） */
export function isPairingCodeActive(host: SessionHost, now: number = Date.now()): boolean {
  return Boolean(host.pairingCode) && !pairingCodeExpired(host.pairingExpiresAt, now)
}

/** 清掉配对码与失败计数 */
export function clearPairingCodeValue(host: SessionHost): void {
  host.pairingCode = ''
  host.pairingExpiresAt = 0
  host.pairingFailures = 0
}

/** 校验并消费配对码：成功即焚；失败累计，达到上限也焚掉 */
export function consumePairingCodeValue(host: SessionHost, presented: string): boolean {
  if (!isPairingCodeActive(host)) {
    clearPairingCodeValue(host)
    return false
  }
  if (pairingCodeMatches(host.pairingCode, presented)) {
    clearPairingCodeValue(host)
    return true
  }
  host.pairingFailures += 1
  if (host.pairingFailures >= PAIRING_CODE_MAX_ATTEMPTS) clearPairingCodeValue(host)
  return false
}
