import { describe, expect, it, vi, beforeEach } from 'vitest'
import { PassThrough } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

const { rpcMock, settingsRef, saveMock, statusSnapshotMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  settingsRef: { current: {} as Record<string, unknown> },
  saveMock: vi.fn(),
  statusSnapshotMock: vi.fn()
}))

vi.mock('electron', () => ({ app: { getVersion: () => '1.3.7', getPath: () => process.cwd() } }))
vi.mock('electron-log', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
vi.mock('../../utils/aria2Rpc', () => ({ callAria2Rpc: rpcMock }))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800 }) }))
vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => settingsRef.current,
  saveSettings: saveMock
}))
vi.mock('./webConsoleMetrics', () => ({
  buildStatusSnapshot: statusSnapshotMock,
  buildQueueSnapshot: vi.fn().mockResolvedValue({})
}))

const { WebConsoleServer } = await import('../webConsoleServer')
const { WEB_CONSOLE_SESSION_COOKIE } = await import('../../utils/webConsoleAuth')
const { ipMatchesRule, parseAllowedIps, isSameOrigin } = await import('./webConsoleNet')
const { LoginLimiter, TokenBucketLimiter } = await import('./webConsoleRateLimit')
const { AUDIT_DETAIL_MAX_BYTES, AUDIT_TOTAL_MAX_BYTES, sanitizeAuditDetail } = await import('./webConsoleAudit')
const { MAX_SSE_BUFFER_BYTES, writeSseChunk } = await import('./webConsoleSse')

type AnyServer = {
  handle: (req: IncomingMessage, res: ServerResponse, allowed: string[]) => Promise<void>
  servePublic: (pathname: string, res: ServerResponse) => boolean
  apply: () => Promise<{ running: boolean; port: number; token: string; error?: string }>
  stop: () => Promise<void>
  getStatus: () => { running: boolean; url: string; tls?: boolean; error?: string; audit: unknown[] }
  token: string
  bindHost: string
  sessions: Map<string, unknown>
  sseClients: Map<unknown, { token: string; ip: string; sessionId?: string }>
  auditLog: { time: string; ip: string; action: string; detail: string; success: boolean }[]
  record: (ip: string, action: string, detail: string, success: boolean) => void
  [key: string]: unknown
}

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
  return { res: res as unknown as ServerResponse, out }
}

function makeStreamRes() {
  const out: { status?: number; headers?: Record<string, string>; chunks: string[]; ended: boolean } = {
    chunks: [],
    ended: false
  }
  const res = {
    writableLength: 0,
    writeHead(status: number, headers?: Record<string, string>) {
      out.status = status
      out.headers = headers || {}
      return res
    },
    write(chunk: string) {
      out.chunks.push(String(chunk))
      return true
    },
    end() {
      out.ended = true
      return res
    },
    on() {
      return res
    }
  }
  return { res: res as unknown as ServerResponse & { writableLength: number; ended?: boolean }, out }
}

function makeReq(method: string, url: string, headers: Record<string, string> = {}, body?: string, ip = '127.0.0.1') {
  const stream = new PassThrough() as unknown as IncomingMessage & { end: (chunk?: string) => void }
  Object.assign(stream, {
    method,
    url,
    headers: { host: '127.0.0.1:6802', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    socket: { remoteAddress: ip }
  })
  if (body !== undefined) stream.end(body)
  return stream
}

function makeServer(settings: Record<string, unknown> = {}): AnyServer {
  settingsRef.current = settings
  const server = new WebConsoleServer() as unknown as AnyServer
  const config = (settings.webConsole ?? {}) as { token?: string }
  server.token = String(config.token || '')
  server.bindHost = '127.0.0.1'
  return server
}

function cookieFrom(out: { headers?: Record<string, string> }): string {
  return String(out.headers?.['Set-Cookie'] || '').split(';')[0]
}

async function login(server: AnyServer, token = MASTER): Promise<{ cookie: string; out: { status?: number; headers?: Record<string, string>; body?: string } }> {
  const res = makeRes()
  await server.handle(makeReq('POST', '/api/session', {}, JSON.stringify({ token })), res.res, [])
  return { cookie: cookieFrom(res.out), out: res.out }
}

const MASTER = 'master-token-0123456789'

beforeEach(() => {
  rpcMock.mockReset()
  saveMock.mockReset()
  statusSnapshotMock.mockReset()
  statusSnapshotMock.mockResolvedValue({})
  settingsRef.current = {}
})

describe('webConsoleNet hardening', () => {
  it('严格解析 allowedIps：空位宽、IPv6、非法主机名都拒绝', () => {
    expect(parseAllowedIps(['192.168.1.0/']).error).toContain('CIDR 位宽不能为空')
    expect(parseAllowedIps(['not-an-ip/24']).error).toContain('不是合法的 IPv4')
    expect(parseAllowedIps(['fd00::1']).error).toContain('不支持 IPv6')
    expect(parseAllowedIps(['10.0.0.0/33']).error).toContain('0-32')
    expect(parseAllowedIps(['   ']).error).toContain('不能包含空规则')
    expect(parseAllowedIps(['localhost', '::1', '192.168.1.0/24', '*'])).toEqual({
      rules: ['127.0.0.1', '127.0.0.1', '192.168.1.0/24', '*']
    })
    expect(ipMatchesRule('::1', 'localhost')).toBe(true)
    expect(ipMatchesRule('::1', '127.0.0.1')).toBe(true)
  })

  it('同源比较接受默认端口，拒绝错误主机与非 http(s) 协议', () => {
    expect(isSameOrigin('https://example.com', 'example.com')).toBe(true)
    expect(isSameOrigin('https://example.com', 'example.com:443')).toBe(true)
    expect(isSameOrigin('http://example.com', 'example.com:80')).toBe(true)
    expect(isSameOrigin('http://example.com:8080', 'example.com')).toBe(false)
    expect(isSameOrigin('https://evil.example.com', 'example.com')).toBe(false)
    expect(isSameOrigin('ftp://example.com', 'example.com')).toBe(false)
  })

  it('登录限流按滑动窗口锁定并指数退避', () => {
    const limiter = new LoginLimiter(15 * 60 * 1000, 5, 60 * 1000)
    const now = 1_000_000
    for (let i = 0; i < 5; i += 1) limiter.recordFailure('1.2.3.4', now)
    const blocked = limiter.check('1.2.3.4', now)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterMs).toBeGreaterThan(0)
    expect(limiter.check('1.2.3.4', now + 61_000).allowed).toBe(true)
    limiter.recordSuccess('1.2.3.4')
    expect(limiter.check('1.2.3.4', now + 62_000).allowed).toBe(true)
  })

  it('令牌桶容量耗尽后按 refill 速率恢复', () => {
    const limiter = new TokenBucketLimiter()
    const now = 2_000_000
    expect(limiter.consume('k', { capacity: 2, refillPerSecond: 1 }, now).allowed).toBe(true)
    expect(limiter.consume('k', { capacity: 2, refillPerSecond: 1 }, now).allowed).toBe(true)
    expect(limiter.consume('k', { capacity: 2, refillPerSecond: 1 }, now).allowed).toBe(false)
    expect(limiter.consume('k', { capacity: 2, refillPerSecond: 1 }, now + 1000).allowed).toBe(true)
  })
})

describe('WebConsoleServer apply hardening', () => {
  it('弱令牌拒绝启动', async () => {
    settingsRef.current = { webConsole: { enabled: true, port: 39751, token: '0000000000000000' } }
    const server = new WebConsoleServer()
    const result = await server.apply()
    expect(result.running).toBe(false)
    expect(result.error).toContain('至少需要 16 个字符')
  })

  it('弱细粒度令牌同样拒绝启动', async () => {
    settingsRef.current = {
      webConsole: {
        enabled: true,
        port: 39752,
        token: MASTER,
        tokens: [{ id: 'weak', name: '弱', token: 'aaaaaaaaaaaaaaaa', scopes: ['tasks:read'] }]
      }
    }
    const server = new WebConsoleServer()
    const result = await server.apply()
    expect(result.running).toBe(false)
    expect(result.error).toContain('细粒度令牌')
  })

  it('非法 allowedIps 拒绝启动而不是静默放行', async () => {
    settingsRef.current = {
      webConsole: { enabled: true, port: 39752, token: MASTER, allowedIps: ['192.168.1.0/'] }
    }
    const server = new WebConsoleServer()
    const result = await server.apply()
    expect(result.running).toBe(false)
    expect(result.error).toContain('CIDR 位宽')
  })
})

describe('HTTP 请求防护', () => {
  it('畸形 Host、外部 Host、absolute-form URL 均拒绝', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    let res = makeRes()
    await server.handle(makeReq('GET', '/api/status', { host: 'bad host' }), res.res, [])
    expect(res.out.status).toBe(400)
    expect(JSON.parse(res.out.body || '{}').error).toBe('invalid_host')

    res = makeRes()
    await server.handle(makeReq('GET', '/api/status', { host: 'evil.example.com' }), res.res, [])
    expect(res.out.status).toBe(403)

    res = makeRes()
    await server.handle(makeReq('GET', 'http://evil.example.com/api/status'), res.res, [])
    expect(res.out.status).toBe(400)
    expect(JSON.parse(res.out.body || '{}').error).toBe('bad_request')
  })

  it('畸形会话 Cookie 返回 400 而不是 500', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    const res = makeRes()
    await server.handle(makeReq('GET', '/api/audit', { cookie: WEB_CONSOLE_SESSION_COOKIE + '=%E0%A4%A' }), res.res, [])
    expect(res.out.status).toBe(400)
    expect(JSON.parse(res.out.body || '{}').error).toBe('invalid_cookie')
  })

  it('JSON POST 拒绝错误 Content-Type', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    let res = makeRes()
    await server.handle(makeReq('POST', '/api/session', { 'content-type': 'text/plain' }, JSON.stringify({ token: MASTER })), res.res, [])
    expect(res.out.status).toBe(415)

    res = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER, 'content-type': 'text/plain' }, JSON.stringify({ uris: ['https://example.com/a.bin'] })), res.res, [])
    expect(res.out.status).toBe(415)
  })

  it('Cookie 写请求要求同源 Origin，Bearer 客户端不强制', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    const session = await login(server)

    let res = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie }, JSON.stringify({ uris: ['https://example.com/a.bin'] })), res.res, [])
    expect(res.out.status).toBe(403)
    expect(JSON.parse(res.out.body || '{}').error).toBe('origin_required')

    res = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie, origin: 'http://evil.example.com' }, JSON.stringify({ uris: ['https://example.com/a.bin'] })), res.res, [])
    expect(res.out.status).toBe(403)
    expect(JSON.parse(res.out.body || '{}').error).toBe('origin_mismatch')

    rpcMock.mockResolvedValueOnce('gid-ok')
    res = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie, origin: 'http://127.0.0.1:6802' }, JSON.stringify({ uris: ['https://example.com/a.bin'] })), res.res, [])
    expect(res.out.status).toBe(200)

    rpcMock.mockResolvedValueOnce('gid-bearer')
    res = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER, 'content-type': '' }, JSON.stringify({ uris: ['https://example.com/a.bin'] })), res.res, [])
    expect(res.out.status).toBe(200)
  })

  it('trustProxy 且来自回环对端时，按代理转发的外部 Host 校验并比较同源', async () => {
    const server = makeServer({ webConsole: { token: MASTER, trustProxy: true } })
    server.trustProxy = true
    const session = await login(server)
    expect(session.out.status).toBe(200)
    const body = JSON.stringify({ uris: ['https://example.com/a.bin'] })
    // 反向代理终止 TLS 时浏览器地址栏是外部域名：代理把它放进 X-Forwarded-Host，或原样保留 Host。
    // 修复前这两种请求都卡在 Host 回环名单或 Origin 不匹配上，经代理的写操作全部 403。
    const variants: Record<string, string>[] = [{ 'x-forwarded-host': 'dl.example.com' }, { host: 'dl.example.com' }]
    for (const headers of variants) {
      rpcMock.mockResolvedValueOnce('gid-proxy')
      const res = makeRes()
      await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie, origin: 'https://dl.example.com', ...headers }, body), res.res, [])
      expect(res.out.status).toBe(200)
    }
    // 同源校验没有放松：外部站点发起的写请求仍然被挡住
    const res = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie, origin: 'https://evil.example.com', 'x-forwarded-host': 'dl.example.com' }, body), res.res, [])
    expect(res.out.status).toBe(403)
    expect(JSON.parse(res.out.body || '{}').error).toBe('origin_mismatch')
    // 读接口同理：外部 Host 配 Bearer 令牌可以访问
    const status = makeRes()
    await server.handle(makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER, host: 'dl.example.com', 'x-forwarded-proto': 'https' }), status.res, [])
    expect(status.out.status).toBe(200)
  })

  it('trustProxy 关闭或对端不是回环地址时忽略 X-Forwarded-Host，安全性不下降', async () => {
    const server = makeServer({ webConsole: { token: MASTER, trustProxy: true } })
    server.trustProxy = true
    const session = await login(server)
    const body = JSON.stringify({ uris: ['https://example.com/a.bin'] })
    // 对端不是回环地址（例如局域网直连并伪造代理头）：不采信 X-Forwarded-Host
    const spoofed = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie, origin: 'https://dl.example.com', 'x-forwarded-host': 'dl.example.com' }, body, '192.168.1.20'), spoofed.res, [])
    expect(spoofed.out.status).toBe(403)
    expect(JSON.parse(spoofed.out.body || '{}').error).toBe('origin_mismatch')
    // 畸形的 X-Forwarded-Host 不被采信：回落到原始 Host，外部 Origin 仍然不匹配
    const malformed = makeRes()
    await server.handle(makeReq('POST', '/api/tasks', { cookie: session.cookie, origin: 'https://dl.example.com', 'x-forwarded-host': 'bad host' }, body), malformed.res, [])
    expect(malformed.out.status).toBe(403)
    expect(JSON.parse(malformed.out.body || '{}').error).toBe('origin_mismatch')
    // trustProxy 关闭：外部 Host 与代理头一律按直连处理（与修复前一致）
    const plain = makeServer({ webConsole: { token: MASTER } })
    const direct = makeRes()
    await plain.handle(makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER, host: 'evil.example.com', 'x-forwarded-host': 'dl.example.com' }), direct.res, [])
    expect(direct.out.status).toBe(403)
  })

  it('DELETE /api/session 缺凭据返回 401，Bearer 有效可退出', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    let res = makeRes()
    await server.handle(makeReq('DELETE', '/api/session'), res.res, [])
    expect(res.out.status).toBe(401)

    res = makeRes()
    await server.handle(makeReq('DELETE', '/api/session', { authorization: 'Bearer ' + MASTER }), res.res, [])
    expect(res.out.status).toBe(200)
  })
})

describe('服务端会话表', () => {
  it('多设备登录互不顶掉，DELETE 只吊销当前会话', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    const first = await login(server)
    const second = await login(server)
    expect(first.cookie).not.toBe(second.cookie)
    expect(server.sessions.size).toBe(2)

    let res = makeRes()
    await server.handle(makeReq('GET', '/api/audit', { cookie: first.cookie }), res.res, [])
    expect(res.out.status).toBe(200)

    res = makeRes()
    await server.handle(makeReq('DELETE', '/api/session', { cookie: first.cookie, origin: 'http://127.0.0.1:6802' }), res.res, [])
    expect(res.out.status).toBe(200)
    expect(server.sessions.size).toBe(1)

    res = makeRes()
    await server.handle(makeReq('GET', '/api/audit', { cookie: first.cookie }), res.res, [])
    expect(res.out.status).toBe(401)

    res = makeRes()
    await server.handle(makeReq('GET', '/api/audit', { cookie: second.cookie }), res.res, [])
    expect(res.out.status).toBe(200)
  })

  it('stop() 清空会话', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    await login(server)
    expect(server.sessions.size).toBe(1)
    await server.stop()
    expect(server.sessions.size).toBe(0)
  })
})

describe('状态缓存与接口限流', () => {
  it('/api/status 复用 1.5s 快照并合并并发请求', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    let release: (value: Record<string, unknown>) => void = () => undefined
    statusSnapshotMock.mockImplementation(() => new Promise<Record<string, unknown>>((resolve) => { release = resolve }))

    const first = server.handle(makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER }), makeRes().res, [])
    const second = server.handle(makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER }), makeRes().res, [])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(statusSnapshotMock).toHaveBeenCalledTimes(1)
    release({ tick: 1 })
    await Promise.all([first, second])
    expect(statusSnapshotMock).toHaveBeenCalledTimes(1)

    const thirdRes = makeRes()
    await server.handle(makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER }), thirdRes.res, [])
    expect(statusSnapshotMock).toHaveBeenCalledTimes(1)
    expect(thirdRes.out.status).toBe(200)
  })

  it('状态接口超过令牌桶后返回 429 与 Retry-After', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    for (let i = 0; i < 60; i += 1) {
      expect((server.rateLimit as (route: string, token: string, ip: string) => number)('status', MASTER, '127.0.0.1')).toBe(0)
    }
    expect((server.rateLimit as (route: string, token: string, ip: string) => number)('status', MASTER, '127.0.0.1')).toBeGreaterThan(0)

    const res = makeRes()
    await server.handle(makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER }), res.res, [])
    expect(res.out.status).toBe(429)
    expect(Number(res.out.headers?.['Retry-After'])).toBeGreaterThan(0)
  })

  it('登录连续失败后锁定返回 429', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    for (let i = 0; i < 5; i += 1) {
      const res = makeRes()
      await server.handle(makeReq('POST', '/api/session', {}, JSON.stringify({ token: 'wrong-token-abcdef' })), res.res, [])
      expect(res.out.status).toBe(401)
    }
    const blocked = makeRes()
    await server.handle(makeReq('POST', '/api/session', {}, JSON.stringify({ token: MASTER })), blocked.res, [])
    expect(blocked.out.status).toBe(429)
    expect(blocked.out.headers?.['Retry-After']).toBeTruthy()
  })
})

describe('审计日志加固', () => {
  it('URI 去 userinfo/query/hash，detail 超长按字节截断', () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    server.record('1.2.3.4', 'add', 'https://user:pass@example.com/file?token=secret#frag', true)
    const first = server.auditLog[server.auditLog.length - 1]
    expect(first.detail).not.toContain('user:')
    expect(first.detail).not.toContain('token=secret')
    expect(first.detail).toContain('https://example.com/file')

    const server2 = makeServer({ webConsole: { token: MASTER } })
    server2.record('1.2.3.4', 'add', 'x'.repeat(5000), true)
    const long = server2.auditLog[server2.auditLog.length - 1]
    expect(Buffer.byteLength(long.detail, 'utf8')).toBeLessThanOrEqual(AUDIT_DETAIL_MAX_BYTES)
    expect(sanitizeAuditDetail('a\u0000b')).toBe('a b')
  })

  it('审计日志总字节不超过上限，401 只记 pathname', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    for (let i = 0; i < 200; i += 1) server.record('1.2.3.4', 'add', 'x'.repeat(4000), true)
    const total = server.auditLog.reduce((sum, entry) => sum + Buffer.byteLength(entry.detail, 'utf8') + Buffer.byteLength(entry.action, 'utf8') + Buffer.byteLength(entry.time, 'utf8') + Buffer.byteLength(entry.ip, 'utf8'), 0)
    expect(total).toBeLessThanOrEqual(AUDIT_TOTAL_MAX_BYTES)

    const res = makeRes()
    await server.handle(makeReq('GET', '/api/audit?token=secret', { authorization: 'Bearer wrong-token-abcdef' }), res.res, [])
    expect(res.out.status).toBe(401)
    const last = server.auditLog[server.auditLog.length - 1]
    expect(last.detail).toBe('/api/audit')
    expect(last.detail).not.toContain('token=secret')
  })
})

describe('SSE 与静态响应加固', () => {
  it('DELETE 当前会话会立即关闭对应 SSE 流', async () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    const session = await login(server)
    const stream = makeStreamRes()
    await server.handle(makeReq('GET', '/api/events', { cookie: session.cookie }), stream.res, [])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(server.sseClients.size).toBe(1)

    const res = makeRes()
    await server.handle(makeReq('DELETE', '/api/session', { cookie: session.cookie, origin: 'http://127.0.0.1:6802' }), res.res, [])
    expect(res.out.status).toBe(200)
    expect(server.sseClients.size).toBe(0)
    expect(stream.out.chunks.join('')).toContain('session_revoked')
    expect(stream.out.ended).toBe(true)
  })

  it('SSE 慢客户端写积压超过阈值即断开', () => {
    const stream = makeStreamRes()
    stream.res.writableLength = MAX_SSE_BUFFER_BYTES + 1
    const host = {
      sseClients: new Map([[stream.res, { token: MASTER, ip: '127.0.0.1' }]]),
      sseTimer: null,
      sseLastBeat: 0,
      sseLastAuthCheck: 0,
      sseLastPayload: '',
      sendJson: vi.fn(),
      record: vi.fn(),
      buildStatusPayload: vi.fn(),
      isSessionActive: vi.fn().mockReturnValue(true)
    }
    writeSseChunk(host as never, 'event: status\ndata: {}\n\n')
    expect(host.sseClients.size).toBe(0)
    expect(stream.out.ended).toBe(true)
    expect(host.record).toHaveBeenCalledWith('127.0.0.1', 'error', expect.stringContaining('积压'), false)
  })

  it('静态资源带 nosniff，HTTPS 时带 HSTS', () => {
    const server = makeServer({ webConsole: { token: MASTER } })
    let res = makeRes()
    expect(server.servePublic('/', res.res)).toBe(true)
    expect(res.out.headers?.['X-Content-Type-Options']).toBe('nosniff')
    expect(res.out.headers?.['Strict-Transport-Security']).toBeUndefined()

    server.tlsEnabled = true
    res = makeRes()
    expect(server.servePublic('/manifest.webmanifest', res.res)).toBe(true)
    expect(res.out.headers?.['Strict-Transport-Security']).toContain('max-age=31536000')

    res = makeRes()
    expect(server.servePublic('/openapi.json', res.res)).toBe(true)
    expect(res.out.headers?.['X-Content-Type-Options']).toBe('nosniff')
    expect(res.out.headers?.['Strict-Transport-Security']).toContain('max-age=31536000')
  })

  it('显式 trustProxy 时 X-Forwarded-Proto=https 的 Cookie 加 Secure', async () => {
    const secureServer = makeServer({ webConsole: { token: MASTER, trustProxy: true } })
    secureServer.trustProxy = true
    let loginRes = makeRes()
    await secureServer.handle(makeReq('POST', '/api/session', { 'x-forwarded-proto': 'https' }, JSON.stringify({ token: MASTER })), loginRes.res, [])
    expect(loginRes.out.headers?.['Set-Cookie']).toContain('Secure')

    const plainServer = makeServer({ webConsole: { token: MASTER } })
    loginRes = makeRes()
    await plainServer.handle(makeReq('POST', '/api/session', { 'x-forwarded-proto': 'https' }, JSON.stringify({ token: MASTER })), loginRes.res, [])
    expect(loginRes.out.headers?.['Set-Cookie']).not.toContain('Secure')
  })
})

describe('监听错误生命周期', () => {
  it('运行期 server error 不清空正在服务的实例', async () => {
    settingsRef.current = { webConsole: { enabled: true, port: 39753, token: MASTER } }
    const server = new WebConsoleServer() as unknown as AnyServer
    const applied = await server.apply()
    expect(applied.running).toBe(true)
    const raw = server.server as { emit: (event: string, error: Error) => void }
    raw.emit('error', new Error('runtime error'))
    expect(server.getStatus().running).toBe(true)
    await server.stop()
  })
})
