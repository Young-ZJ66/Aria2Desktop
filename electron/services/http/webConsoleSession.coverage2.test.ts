import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { LoginLimiter } from './webConsoleRateLimit'

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  saves: [] as unknown[],
  saveThrows: false,
  warn: vi.fn()
}))

vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() } }))
vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => h.settings,
  saveSettings: (next: unknown) => {
    if (h.saveThrows) throw new Error('disk full')
    h.saves.push(next)
  }
}))

const {
  createPairingCodeValue,
  consumePairingCodeValue,
  getActiveSession,
  handleConsoleSession,
  isSessionActive,
  isSessionCookieSecure,
  presentedCredential,
  presentedSessionToken,
  touchTokenLastUsed
} = await import('./webConsoleSession')
const { signSessionToken } = await import('../../utils/webConsoleAuth')

const MASTER = 'master-token-0123456789'
const SECRET = Buffer.from('s'.repeat(32))

type Sent = { status: number; body: Record<string, unknown>; headers?: Record<string, string> }
type Recorded = { ip: string; action: string; detail: string; success: boolean }

function makeRes() {
  const out: { status?: number; headers?: Record<string, string>; body?: string } = {}
  const res = {
    writeHead(status: number, headers?: Record<string, string>) {
      out.status = status
      out.headers = headers || {}
      return res
    },
    end(body?: string | Buffer) {
      out.body = Buffer.isBuffer(body) ? body.toString('binary') : String(body ?? '')
      return res
    }
  }
  return { res: res as never, out }
}

function makeReq(method: string, headers: Record<string, string> = {}): IncomingMessage {
  return { method, headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage
}

function makeHost(overrides: Record<string, unknown> = {}) {
  const host = {
    token: '',
    tlsEnabled: false,
    trustProxy: false,
    sessionSecret: SECRET,
    sessions: new Map<string, Record<string, unknown>>(),
    loginLimiter: new LoginLimiter(),
    pairingCode: '',
    pairingExpiresAt: 0,
    pairingFailures: 0,
    lastUsedWrites: new Map<string, number>(),
    sent: [] as Sent[],
    records: [] as Recorded[],
    closeCalls: [] as string[],
    readBody: vi.fn(async () => ({})),
    sendJson(res: unknown, status: number, body: Record<string, unknown>, headers?: Record<string, string>) {
      host.sent.push({ status, body, headers })
      const target = res as { writeHead: (s: number, h?: Record<string, string>) => void; end: (b?: string) => void }
      target.writeHead(status, headers)
      target.end(JSON.stringify(body))
    },
    record(ip: string, action: string, detail: string, success: boolean) {
      host.records.push({ ip, action, detail, success })
    },
    closeSessionStreams(id: string) {
      host.closeCalls.push(id)
    },
    ...overrides
  }
  return host
}

async function login(host: ReturnType<typeof makeHost>, body: Record<string, unknown>, ip = '127.0.0.1') {
  host.readBody.mockResolvedValueOnce(body)
  const { res, out } = makeRes()
  const done = await handleConsoleSession(host as never, makeReq('POST', { 'content-type': 'application/json' }) as never, res, ip)
  return { done, out }
}

beforeEach(() => {
  h.settings = {}
  h.saves = []
  h.saveThrows = false
  h.warn.mockReset()
})

describe('webConsoleSession coverage2', () => {
  it('isSessionCookieSecure：TLS、trustProxy、X-Forwarded-Proto 与缺失 req', () => {
    expect(isSessionCookieSecure(makeHost({ tlsEnabled: true }) as never)).toBe(true)
    expect(isSessionCookieSecure(makeHost({ trustProxy: true }) as never)).toBe(false)
    const proxied = makeHost({ trustProxy: true })
    expect(isSessionCookieSecure(proxied as never, { headers: { 'x-forwarded-proto': ' HTTPS , http' } } as never)).toBe(true)
    expect(isSessionCookieSecure(proxied as never, { headers: { 'x-forwarded-proto': 'http' } } as never)).toBe(false)
    expect(isSessionCookieSecure(makeHost({ trustProxy: false }) as never, { headers: { 'x-forwarded-proto': 'https' } } as never)).toBe(false)
    expect(isSessionCookieSecure(proxied as never, { headers: {} } as never)).toBe(false)
  })

  it('getActiveSession / isSessionActive：空 id、不存在、过期与 NaN 过期', () => {
    const host = makeHost()
    expect(getActiveSession(host as never, '')).toBeNull()
    expect(getActiveSession(host as never, 'missing')).toBeNull()
    host.sessions.set('expired', { id: 'expired', expiresAt: 100 })
    expect(getActiveSession(host as never, 'expired', 100)).toBeNull()
    expect(host.sessions.has('expired')).toBe(false)
    host.sessions.set('nan', { id: 'nan', expiresAt: Number.NaN })
    expect(getActiveSession(host as never, 'nan')).toBeNull()
    host.sessions.set('valid', { id: 'valid', expiresAt: Date.now() + 60_000 })
    expect(getActiveSession(host as never, 'valid', 1000)).toMatchObject({ id: 'valid' })
    expect(isSessionActive(host as never, 'valid')).toBe(true)
    expect(isSessionActive(host as never, 'nope')).toBe(false)
  })

  it('presentedCredential 支持 Bearer 优先与签名 Cookie，畸形 Cookie 返回空', () => {
    const host = makeHost()
    expect(presentedCredential(host as never, makeReq('GET', { authorization: 'Bearer abc' }))).toEqual({ token: 'abc', sessionId: null })
    expect(presentedSessionToken(host as never, makeReq('GET', { authorization: 'Bearer abc' }))).toBe('abc')

    const id = 'session-1'
    const cookieValue = id + '.' + signSessionToken(SECRET, id)
    host.sessions.set(id, { id, token: 'cookie-token', expiresAt: Date.now() + 60_000 })
    const req = makeReq('GET', { cookie: 'aria2web_session=' + encodeURIComponent(cookieValue) })
    expect(presentedCredential(host as never, req)).toEqual({ token: 'cookie-token', sessionId: id })

    expect(presentedCredential(host as never, makeReq('GET', { cookie: 'aria2web_session=%E0%A4%A' }))).toEqual({ token: '', sessionId: null })
    expect(presentedCredential(host as never, makeReq('GET', { cookie: 'aria2web_session=' + encodeURIComponent('session-1.badsignature') }))).toEqual({ token: '', sessionId: null })
  })

  it('DELETE /api/session：缺凭据 401、Bearer 无效 401、Bearer 有效 200 清 Cookie', async () => {
    const anonymous = makeHost()
    let r = makeRes()
    expect(await handleConsoleSession(anonymous as never, makeReq('DELETE'), r.res, '1.1.1.1')).toBe(true)
    expect(r.out.status).toBe(401)

    h.settings = {}
    const invalid = makeHost()
    r = makeRes()
    await handleConsoleSession(invalid as never, makeReq('DELETE', { authorization: 'Bearer nope' }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(401)
    expect(invalid.records[0]).toMatchObject({ action: 'auth', success: false })

    h.settings = { webConsole: { token: MASTER } }
    const valid = makeHost()
    r = makeRes()
    await handleConsoleSession(valid as never, makeReq('DELETE', { authorization: 'Bearer ' + MASTER }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(200)
    expect(String(r.out.headers?.['Set-Cookie'])).toContain('Max-Age=0')
    expect(valid.records[0]).toMatchObject({ action: 'logout', success: true })
    expect(valid.closeCalls).toEqual([])
  })

  it('DELETE /api/session：Cookie 会话成功时吊销记录并关闭对应 SSE', async () => {
    h.settings = { webConsole: { token: MASTER } }
    const host = makeHost()
    const id = 'cookie-session'
    host.sessions.set(id, { id, token: MASTER, expiresAt: Date.now() + 60_000 })
    const cookie = 'aria2web_session=' + encodeURIComponent(id + '.' + signSessionToken(SECRET, id))
    const r = makeRes()
    await handleConsoleSession(host as never, makeReq('DELETE', { cookie }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(200)
    expect(host.sessions.has(id)).toBe(false)
    expect(host.closeCalls).toEqual([id])
    expect(host.records[0]).toMatchObject({ action: 'logout', success: true })
  })

  it('非 POST/DELETE 返回 false；请求体异常映射 413/400', async () => {
    const host = makeHost()
    expect(await handleConsoleSession(host as never, makeReq('GET'), makeRes().res, '1.1.1.1')).toBe(false)

    const tooLarge = makeHost()
    tooLarge.readBody.mockRejectedValueOnce(new Error('Request body too large'))
    let r = makeRes()
    await handleConsoleSession(tooLarge as never, makeReq('POST', { 'content-type': 'application/json' }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(413)
    expect(JSON.parse(String(r.out.body))).toMatchObject({ code: 'request_body_too_large' })

    const invalidJson = makeHost()
    invalidJson.readBody.mockRejectedValueOnce(new Error('Invalid JSON body'))
    r = makeRes()
    await handleConsoleSession(invalidJson as never, makeReq('POST', { 'content-type': 'application/json' }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(400)
    expect(JSON.parse(String(r.out.body))).toMatchObject({ code: 'invalid_json' })

    const stringThrow = makeHost()
    stringThrow.readBody.mockRejectedValueOnce('weird body failure')
    r = makeRes()
    await handleConsoleSession(stringThrow as never, makeReq('POST', { 'content-type': 'application/json' }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(400)
    expect(JSON.parse(String(r.out.body))).toMatchObject({ error: 'weird body failure', code: 'invalid_json' })
  })

  it('登录成功创建服务端会话并写 HttpOnly Cookie；错误令牌 401 并累计失败', async () => {
    h.settings = { webConsole: { token: MASTER } }
    const host = makeHost()
    const ok = await login(host, { token: MASTER })
    expect(ok.out.status).toBe(200)
    expect(host.sessions.size).toBe(1)
    expect(String(ok.out.headers?.['Set-Cookie'])).toContain('HttpOnly')
    expect(host.records[0]).toMatchObject({ action: 'login', success: true })

    const bad = makeHost()
    const fail = await login(bad, { token: 'wrong-token-0123456789' })
    expect(fail.out.status).toBe(401)
    expect(bad.records[0]).toMatchObject({ action: 'auth', success: false })
  })

  it('细粒度令牌登录写入 lastUsedAt，60 秒节流；配置缺失与写盘失败安全', async () => {
    h.settings = { webConsole: { token: '', tokens: [{ id: 'tok-1', token: 'good-scoped-token-123456', scopes: ['tasks:read'] }, { id: 'tok-2', token: 'good-scoped-token-123456', scopes: ['tasks:write'] }] } }
    const host = makeHost()
    const result = await login(host, { token: 'good-scoped-token-123456' })
    expect(result.out.status).toBe(200)
    expect(JSON.parse(String(result.out.body))).toMatchObject({ scopes: ['tasks:read'] })
    expect(h.saves).toHaveLength(1)
    const saved = h.saves[0] as { webConsole: { tokens: { lastUsedAt?: string }[] } }
    expect(typeof saved.webConsole.tokens[0].lastUsedAt).toBe('string')
    expect(saved.webConsole.tokens[1].lastUsedAt).toBeUndefined()

    h.saves = []
    touchTokenLastUsed(host as never, 'tok-1')
    touchTokenLastUsed(host as never, 'tok-1')
    expect(h.saves).toHaveLength(0)

    h.settings = {}
    host.lastUsedWrites.clear()
    touchTokenLastUsed(host as never, 'ghost')
    expect(h.saves).toHaveLength(0)
    expect(host.lastUsedWrites.get('ghost')).toBeTypeOf('number')

    h.settings = { webConsole: { tokens: [{ id: 'tok-err' }] } }
    h.saveThrows = true
    host.lastUsedWrites.clear()
    touchTokenLastUsed(host as never, 'tok-err')
    expect(h.warn).toHaveBeenCalled()
  })

  it('登录限流命中返回 429 与 Retry-After', async () => {
    h.settings = { webConsole: { token: MASTER } }
    const host = makeHost({
      loginLimiter: {
        check: vi.fn(() => ({ allowed: false, retryAfterMs: 2500 })),
        recordFailure: vi.fn(),
        recordSuccess: vi.fn()
      }
    })
    const r = makeRes()
    await handleConsoleSession(host as never, makeReq('POST', { 'content-type': 'application/json', authorization: 'Bearer ' + MASTER }), r.res, '1.1.1.1')
    expect(r.out.status).toBe(429)
    expect(r.out.headers?.['Retry-After']).toBe('3')
    expect(host.records[0].detail).toContain('过于频繁')
  })

  it('配对码：成功换 admin 会话、错误码 401、输错 5 次作废', async () => {
    h.settings = {}
    const host = makeHost({ token: MASTER })
    const { code } = createPairingCodeValue(host as never)
    const ok = await login(host, { pairingCode: code.toLowerCase() })
    expect(ok.out.status).toBe(200)
    expect(JSON.parse(String(ok.out.body))).toMatchObject({ scopes: ['admin'] })
    expect(host.pairingCode).toBe('')

    const again = await login(host, { pairingCode: code })
    expect(again.out.status).toBe(401)

    const emptyHost = makeHost({ token: '' })
    createPairingCodeValue(emptyHost as never)
    const noToken = await login(emptyHost, { pairingCode: emptyHost.pairingCode })
    expect(noToken.out.status).toBe(401)

    const failing = makeHost({ token: MASTER })
    createPairingCodeValue(failing as never)
    for (let i = 0; i < 5; i += 1) expect(consumePairingCodeValue(failing as never, 'WRONG-CODE')).toBe(false)
    expect(failing.pairingCode).toBe('')
  })

  it('createSessionCookie 清理过期并淘汰最老会话（106/109-110）', async () => {
    h.settings = { webConsole: { token: MASTER } }
    const host = makeHost()
    const now = Date.now()
    host.sessions.set('expired', { id: 'expired', token: 'x', expiresAt: now - 1, createdAt: 0 })
    for (let i = 0; i < 100; i += 1) {
      host.sessions.set('s' + i, { id: 's' + i, token: 'x', expiresAt: now + 1_000_000, createdAt: now - 100_000 + i })
    }
    expect(host.sessions.size).toBe(101)
    const result = await login(host, { token: MASTER })
    expect(result.out.status).toBe(200)
    expect(host.sessions.size).toBe(100)
    expect(host.sessions.has('expired')).toBe(false)
    expect(host.sessions.has('s0')).toBe(false)
    expect(host.sessions.has('s1')).toBe(true)
  })
})
