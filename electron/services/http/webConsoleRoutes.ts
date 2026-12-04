/**
 * Web 控制台的路由分发（原先整段在 WebConsoleServer.handle 里）。
 *
 * 顺序即语义，改动任何一步都会变成一个安全洞：
 * 1) IP 白名单最先拒绝（在解析 URL 之前，连路径都不给看）；
 * 2) 校验 Host 与畸形 URL/Cookie，避免 DNS rebinding 与 URL 解析异常；
 * 3) 静态资源与登录页免鉴权（否则用户没地方输入令牌）；
 * 4) /api/session 排在鉴权之前（登录时手里只有令牌，还没有 Cookie）；
 * 5) 路由→scope 映射必须命中，未注册路径直接 404（不泄露"存在但无权限"）；
 * 6) 再校验令牌与 scope、Cookie 请求的 Origin，最后才触碰 aria2。
 */
import type http from 'node:http'
import * as path from 'node:path'
import { app } from 'electron'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { isAllowedDownloadUri } from '../../utils/extensionApiCore'
import { isPathInside } from '../../utils/pathContainment'
import { resolveBaseDownloadDir } from '../../../src/shared/fileCategories'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { isPublicPath, parseSessionCookie, resolveAuthFromSettings, routeScope, scopeAllows } from '../../utils/webConsoleAuth'
import { hostHeaderHostname, ipMatchesRule, isSameOrigin, normalizeIp } from './webConsoleNet'
import type { AuditEntry } from './webConsoleTypes'

export type RateLimitRoute = 'status' | 'queue' | 'tasks'

/** 路由层需要宿主提供的能力；实现仍在 WebConsoleServer 上（单测直接调用这些方法） */
export interface RouteHost {
  /** 取请求携带的凭据：Bearer 优先，其次服务端会话 Cookie */
  presentedCredential(req: http.IncomingMessage): { token: string; sessionId: string | null }
  /** Host 头是否属于本机监听地址（0.0.0.0 模式下防 DNS rebinding） */
  isAllowedHostHeader(hostHeader: string): boolean
  /**
   * 反向代理场景下请求对外呈现的 Host（trustProxy 且对端为回环时取 X-Forwarded-Host / 原始 Host）；
   * 不适用（直连、未信任代理、对端不是回环）返回 null，调用方照旧用原始 Host 头。
   */
  forwardedHostHeader(req: http.IncomingMessage): string | null
  /** /api/session 的处理（返回 true 表示已写完响应） */
  handleSession(req: http.IncomingMessage, res: http.ServerResponse, ip: string): Promise<boolean>
  /** 记录令牌最近使用时间（节流写盘） */
  touchToken(tokenId: string): void
  /** 令牌桶：返回需要等待的秒数，0 表示放行 */
  rateLimit(route: RateLimitRoute, token: string, ip: string): number
  buildStatusPayload(): Promise<Record<string, unknown>>
  buildQueuePayload(): Promise<Record<string, unknown>>
  attachEventStream(req: http.IncomingMessage, res: http.ServerResponse, token: string, ip: string, sessionId?: string): void
  ensureAuditLoaded(): void
  auditLog: AuditEntry[]
  readBody(req: http.IncomingMessage): Promise<Record<string, unknown>>
  sendJson(res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void
  record(ip: string, action: string, detail: string, success: boolean): void
  servePublic(pathname: string, res: http.ServerResponse): boolean
  /** 500 的详细错误只进日志，响应给客户端固定文案 */
  logError(message: string, error: unknown): void
}

/** Content-Type 只接受 application/json（允许 charset 参数） */
function isJsonContentType(req: http.IncomingMessage): boolean {
  const value = String(req.headers['content-type'] || '').trim()
  return /^application\/json\s*(?:;|$)/i.test(value)
}

/** 从 Origin 或 Referer 中取一个用于同源比较的值 */
function requestOrigin(req: http.IncomingMessage): string {
  const origin = String(req.headers.origin || '').trim()
  if (origin) return origin
  return String(req.headers.referer || '').trim()
}

/** 处理一次请求：鉴权顺序与响应状态码与拆分前逐字一致 */
export async function handleConsoleRequest(
  host: RouteHost,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowed: string[]
): Promise<void> {
  const ip = normalizeIp(req.socket.remoteAddress || '')
  if (allowed.length > 0 && !allowed.some(rule => ipMatchesRule(ip, rule))) {
    host.record(ip, 'deny', 'IP 不在白名单', false)
    host.sendJson(res, 403, { ok: false, error: 'Forbidden' })
    return
  }

  const rawHostHeader = String(req.headers.host || '').trim()
  // 经反向代理终止 TLS 时浏览器地址栏是外部域名，与回环监听地址不同：服务器确认这是可信代理
  // 转发的请求后，Host 校验与同源比较都改按它对外呈现的 Host 进行（见 WebConsoleServer.forwardedHostHeader）。
  const proxiedHostHeader = host.forwardedHostHeader(req)
  const hostHeader = proxiedHostHeader ?? rawHostHeader
  const hostname = hostHeaderHostname(hostHeader)
  if (!hostname) {
    host.record(ip, 'deny', 'Host 无法解析', false)
    host.sendJson(res, 400, { ok: false, error: 'invalid_host', code: 'invalid_host' })
    return
  }
  // 代理转发的请求不套用本机地址名单：那是对直连请求防 DNS rebinding 的约束，代理请求不经过这条路径
  if (proxiedHostHeader === null && !host.isAllowedHostHeader(hostHeader)) {
    // 绑定 0.0.0.0 时 Host 必须命中本机地址：否则 DNS rebinding 可以把恶意域名解析到本机
    host.record(ip, 'deny', `Host 不在允许列表: ${hostname}`, false)
    host.sendJson(res, 403, { ok: false, error: 'invalid_host', code: 'invalid_host' })
    return
  }

  let url: URL
  try {
    const base = 'http://' + hostHeader
    url = new URL(req.url || '/', base)
    // 显式拒绝 absolute-form / 协议相对 URL 改写 Host 的情况
    if (url.host !== new URL(base).host) throw new Error('host mismatch')
  } catch {
    host.record(ip, 'deny', '请求 URL 无法解析', false)
    host.sendJson(res, 400, { ok: false, error: 'bad_request', code: 'bad_request' })
    return
  }
  const pathname = url.pathname

  // Cookie 头里的 % 转义非法时 decodeURIComponent 会抛异常；这里统一 400，避免 500
  const cookie = parseSessionCookie(req.headers.cookie)
  if (cookie.malformed) {
    host.record(ip, 'deny', '会话 Cookie 无法解析', false)
    host.sendJson(res, 400, { ok: false, error: 'invalid_cookie', code: 'invalid_cookie' })
    return
  }

  const bearer = String(req.headers.authorization || '').startsWith('Bearer ')
  const cookieAuth = !bearer && Boolean(String(req.headers.cookie || '').trim())
  const nonGet = req.method !== 'GET' && req.method !== 'HEAD'

  // JSON POST 强制 application/json。浏览器会话必须始终带 JSON 头；无 Origin 的
  // Bearer/CLI 客户端保留缺省兼容（旧脚本可能不带），但带错类型一律 415。
  if (req.method === 'POST' && pathname.startsWith('/api/')) {
    const hasContentType = Boolean(String(req.headers['content-type'] || '').trim())
    const mustBeJson = hasContentType || cookieAuth || pathname === '/api/session'
    if (mustBeJson && !isJsonContentType(req)) {
      host.record(ip, 'deny', `Content-Type 不支持: ${pathname}`, false)
      host.sendJson(res, 415, { ok: false, error: 'unsupported_media_type', code: 'unsupported_media_type' })
      return
    }
  }

  // Cookie 会话的非 GET 请求必须同源：SameSite=Strict 已挡大部分 CSRF，
  // 但旧浏览器/同站子域仍需 Origin/Referer 兜底；Bearer 客户端不受影响（CLI 没有 Origin）。
  const originCheckRequired = cookieAuth && nonGet && !(req.method === 'POST' && pathname === '/api/session')
  if (originCheckRequired) {
    const origin = requestOrigin(req)
    if (!origin) {
      host.record(ip, 'deny', `缺少 Origin/Referer: ${pathname}`, false)
      host.sendJson(res, 403, { ok: false, error: 'origin_required', code: 'origin_required' })
      return
    }
    if (!isSameOrigin(origin, hostHeader)) {
      host.record(ip, 'deny', `Origin 不匹配: ${pathname}`, false)
      host.sendJson(res, 403, { ok: false, error: 'origin_mismatch', code: 'origin_mismatch' })
      return
    }
  }

  // 静态资源与文档：免鉴权（登录页必须能打开，否则无法输入令牌）
  if (req.method === 'GET' && isPublicPath(pathname) && host.servePublic(pathname, res)) return

  // 会话接口必须排在鉴权之前：登录时用户手里只有令牌，还没有 Cookie
  if (pathname === '/api/session' && (req.method === 'POST' || req.method === 'DELETE')) {
    if (await host.handleSession(req, res, ip)) return
  }

  const required = routeScope(req.method || 'GET', pathname)
  if (!required) {
    host.sendJson(res, 404, { ok: false, error: 'Not found' })
    return
  }

  const credential = host.presentedCredential(req)
  const auth = resolveAuthFromSettings(getSettingsFresh(), credential.token)
  if (!auth) {
    host.record(ip, 'auth', pathname, false)
    host.sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    return
  }
  if (!scopeAllows(auth.scopes, required)) {
    host.record(ip, 'scope', `${pathname} 需要 ${required}`, false)
    host.sendJson(res, 403, { ok: false, error: 'insufficient_scope', required })
    return
  }
  if (auth.tokenId) host.touchToken(auth.tokenId)

  try {
    if (req.method === 'GET' && pathname === '/api/status') {
      const retryAfter = host.rateLimit('status', credential.token, ip)
      if (retryAfter > 0) {
        host.sendJson(res, 429, { ok: false, error: 'rate_limited', code: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
        return
      }
      host.sendJson(res, 200, { ok: true, ...(await host.buildStatusPayload()) })
      return
    }

    // SSE：任务状态变化即时推送，替代页面上的 3 秒轮询。
    // Cookie 会话额外记录 sessionId：DELETE /api/session 后立刻关闭对应长连接。
    if (req.method === 'GET' && pathname === '/api/events') {
      host.attachEventStream(req, res, credential.token, ip, credential.sessionId || undefined)
      return
    }

    if (req.method === 'GET' && pathname === '/api/queue') {
      const retryAfter = host.rateLimit('queue', credential.token, ip)
      if (retryAfter > 0) {
        host.sendJson(res, 429, { ok: false, error: 'rate_limited', code: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
        return
      }
      host.sendJson(res, 200, { ok: true, ...(await host.buildQueuePayload()) })
      return
    }

    if (req.method === 'GET' && pathname === '/api/audit') {
      host.ensureAuditLoaded()
      host.sendJson(res, 200, { ok: true, items: host.auditLog.slice(-100).reverse() })
      return
    }

    if (req.method === 'POST' && pathname === '/api/tasks') {
      const retryAfter = host.rateLimit('tasks', credential.token, ip)
      if (retryAfter > 0) {
        host.sendJson(res, 429, { ok: false, error: 'rate_limited', code: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
        return
      }
      const body = await host.readBody(req)
      const uris = Array.isArray(body.uris)
        ? body.uris.map((value) => String(value).trim()).filter(Boolean)
        : []
      if (uris.length === 0) {
        host.sendJson(res, 400, { ok: false, error: 'uris is required', code: 'uris_required' })
        return
      }
      if (uris.length > 200) {
        host.sendJson(res, 400, { ok: false, error: 'too_many_uris', code: 'too_many_uris', max: 200 })
        return
      }
      const invalidUris = uris.filter((uri) => !isAllowedDownloadUri(uri))
      if (invalidUris.length > 0) {
        host.sendJson(res, 400, { ok: false, error: 'invalid_uri', code: 'invalid_uri', uris: invalidUris.slice(0, 10) })
        return
      }

      // tasks:write 只允许写入下载根目录或其相对子目录，避免令牌被拿来向任意路径落盘。
      let targetDir = ''
      if (body.dir !== undefined && body.dir !== null && body.dir !== '') {
        if (typeof body.dir !== 'string') {
          host.sendJson(res, 400, { ok: false, error: 'invalid_dir', code: 'invalid_dir' })
          return
        }
        const requested = body.dir.trim()
        const baseDir = path.resolve(resolveBaseDownloadDir(getSettingsFresh() ?? undefined) || app.getPath('downloads'))
        const resolved = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(baseDir, requested)
        if (!requested || !isPathInside(resolved, baseDir)) {
          host.sendJson(res, 400, { ok: false, error: 'dir_outside_download_root', code: 'dir_outside_download_root' })
          return
        }
        targetDir = resolved
      }

      const options = targetDir ? { dir: targetDir } : {}
      const gid = await callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.addUri', params: [uris, options] })
      host.record(ip, 'add', `${uris.join(' ')} -> ${targetDir || 'default'}`, true)
      host.sendJson(res, 200, { ok: true, gid, dir: targetDir || undefined })
      return
    }

    const bulkAction = pathname.match(/^\/api\/tasks\/(pauseAll|unpauseAll)$/)
    if (req.method === 'POST' && bulkAction) {
      const retryAfter = host.rateLimit('tasks', credential.token, ip)
      if (retryAfter > 0) {
        host.sendJson(res, 429, { ok: false, error: 'rate_limited', code: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
        return
      }
      const action = bulkAction[1]
      const method = action === 'pauseAll' ? 'aria2.pauseAll' : 'aria2.unpauseAll'
      await callAria2Rpc({ ...activeRpcOptions(), method, params: [] })
      host.record(ip, action, 'all', true)
      host.sendJson(res, 200, { ok: true })
      return
    }

    const taskAction = pathname.match(/^\/api\/tasks\/([^/]+)\/(pause|resume|remove)$/)
    if (req.method === 'POST' && taskAction) {
      const retryAfter = host.rateLimit('tasks', credential.token, ip)
      if (retryAfter > 0) {
        host.sendJson(res, 429, { ok: false, error: 'rate_limited', code: 'rate_limited' }, { 'Retry-After': String(retryAfter) })
        return
      }
      let gid: string
      try {
        gid = decodeURIComponent(taskAction[1])
      } catch {
        host.sendJson(res, 400, { ok: false, error: 'invalid_gid', code: 'invalid_gid' })
        return
      }
      const action = taskAction[2]
      const method = action === 'pause' ? 'aria2.pause' : action === 'resume' ? 'aria2.unpause' : 'aria2.forceRemove'
      await callAria2Rpc({ ...activeRpcOptions(), method, params: [gid] })
      host.record(ip, action, gid, true)
      host.sendJson(res, 200, { ok: true })
      return
    }

    host.sendJson(res, 404, { ok: false, error: 'Not found' })
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    const status = raw === 'Request body too large' ? 413 : raw === 'Invalid JSON body' ? 400 : 500
    // 详细错误只写日志；客户端只拿到稳定错误码/固定文案，避免泄露内部路径与堆栈
    const publicError = status === 500 ? 'Internal server error' : raw
    if (status === 500) host.logError('[WebConsole] Request failed:', error)
    host.record(ip, 'error', publicError, false)
    // 注意 413 不要加 Connection: close：请求体还没读完就关连接，内核会对未读数据回 RST，
    // 客户端在读到响应前就被重置（只剩 socket hang up / ECONNRESET）。保持 keep-alive，
    // 剩余请求体由 Node 丢弃，连接读完请求体后照常复用。
    host.sendJson(res, status, {
      ok: false,
      error: publicError,
      ...(status === 500 ? {} : { code: status === 413 ? 'request_body_too_large' : 'invalid_json' })
    })
  }
}
