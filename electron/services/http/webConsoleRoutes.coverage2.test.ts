import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as path from 'node:path'
import type { IncomingMessage } from 'node:http'

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  rpc: vi.fn(),
  downloads: '/tmp/aria2-downloads'
}))

vi.mock('electron', () => ({ app: { getPath: (name: string) => (name === 'downloads' ? h.downloads : process.cwd()) } }))
vi.mock('../../utils/aria2Rpc', () => ({ callAria2Rpc: h.rpc }))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800 }) }))
vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.settings }))

const { handleConsoleRequest } = await import('./webConsoleRoutes')

const MASTER = 'master-token-0123456789'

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

function makeReq(method: string | undefined, url: string | undefined, headers: Record<string, string> = {}, body?: string, ip = '127.0.0.1') {
  const req: Record<string, unknown> = {
    method,
    url,
    headers: { host: '127.0.0.1:6802', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    socket: { remoteAddress: ip }
  }
  if (body !== undefined) req.bodyText = body
  return req as unknown as IncomingMessage
}

function makeHost(overrides: Record<string, unknown> = {}) {
  const host = {
    presentedCredential: vi.fn(() => ({ token: MASTER, sessionId: null })),
    isAllowedHostHeader: vi.fn(() => true),
    forwardedHostHeader: vi.fn(() => null),
    handleSession: vi.fn(async () => true),
    touchToken: vi.fn(),
    rateLimit: vi.fn(() => 0),
    buildStatusPayload: vi.fn(async () => ({ status: 'ok' })),
    buildQueuePayload: vi.fn(async () => ({ queue: [] })),
    attachEventStream: vi.fn(),
    ensureAuditLoaded: vi.fn(),
    auditLog: [] as unknown[],
    readBody: vi.fn(async () => ({})),
    sent: [] as { status: number; body: Record<string, unknown>; headers?: Record<string, string> }[],
    records: [] as { ip: string; action: string; detail: string; success: boolean }[],
    loggedErrors: [] as unknown[],
    sendJson(res: unknown, status: number, body: Record<string, unknown>, headers?: Record<string, string>) {
      host.sent.push({ status, body, headers })
      const target = res as { writeHead: (s: number, h?: Record<string, string>) => void; end: (b?: string) => void }
      target.writeHead(status, headers)
      target.end(JSON.stringify(body))
    },
    record(ip: string, action: string, detail: string, success: boolean) {
      host.records.push({ ip, action, detail, success })
    },
    servePublic: vi.fn(() => false),
    logError(message: string, error: unknown) {
      host.loggedErrors.push({ message, error })
    },
    ...overrides
  }
  return host
}

async function run(host: ReturnType<typeof makeHost>, req: IncomingMessage, allowed: string[] = []) {
  const { res, out } = makeRes()
  await handleConsoleRequest(host as never, req, res, allowed)
  return out
}

beforeEach(() => {
  h.settings = { webConsole: { token: MASTER } }
  h.rpc.mockReset()
  h.rpc.mockResolvedValue('gid-1')
  h.downloads = '/tmp/aria2-downloads'
})

describe('webConsoleRoutes coverage2', () => {
  it('/api/queue 命中限流返回 429（195-197）', async () => {
    const host = makeHost()
    host.rateLimit.mockReturnValue(5)
    const out = await run(host, makeReq('GET', '/api/queue', { authorization: 'Bearer ' + MASTER }))
    expect(out.status).toBe(429)
    expect(out.headers?.['Retry-After']).toBe('5')
    expect(JSON.parse(String(out.body))).toMatchObject({ code: 'rate_limited' })
  })

  it('/api/tasks 创建命中限流返回 429（211-213）', async () => {
    const host = makeHost()
    host.rateLimit.mockReturnValue(2)
    const out = await run(host, makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER }, JSON.stringify({ uris: ['https://e.com/a'] })))
    expect(out.status).toBe(429)
    expect(out.headers?.['Retry-After']).toBe('2')
    expect(host.readBody).not.toHaveBeenCalled()
  })

  it('批量 pauseAll/unpauseAll 命中限流返回 429（260-262）', async () => {
    const host = makeHost()
    host.rateLimit.mockReturnValue(3)
    const out = await run(host, makeReq('POST', '/api/tasks/pauseAll', { authorization: 'Bearer ' + MASTER }, '{}'))
    expect(out.status).toBe(429)
    expect(out.headers?.['Retry-After']).toBe('3')
  })

  it('单任务操作命中限流返回 429（275-277）', async () => {
    const host = makeHost()
    host.rateLimit.mockReturnValue(4)
    const out = await run(host, makeReq('POST', '/api/tasks/g1/pause', { authorization: 'Bearer ' + MASTER }, '{}'))
    expect(out.status).toBe(429)
    expect(out.headers?.['Retry-After']).toBe('4')
  })

  it('gid 畸形百分号转义返回 400 invalid_gid（283-284）', async () => {
    const host = makeHost()
    const out = await run(host, makeReq('POST', '/api/tasks/%E0%A4%A/pause', { authorization: 'Bearer ' + MASTER }, '{}'))
    expect(out.status).toBe(400)
    expect(JSON.parse(String(out.body))).toMatchObject({ code: 'invalid_gid' })
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('创建任务：dir 相对下载根解析（无配置时回落 app.getPath downloads）（241）', async () => {
    const host = makeHost()
    host.readBody.mockResolvedValue({ uris: ['https://e.com/a.bin'], dir: 'sub' })
    const out = await run(host, makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER }, '{}'))
    expect(out.status).toBe(200)
    expect(h.rpc).toHaveBeenCalledWith(expect.objectContaining({
      method: 'aria2.addUri',
      params: [['https://e.com/a.bin'], { dir: path.resolve(h.downloads, 'sub') }]
    }))
    expect(JSON.parse(String(out.body))).toMatchObject({ gid: 'gid-1', dir: path.resolve(h.downloads, 'sub') })
  })

  it('创建任务：配置了下载目录时优先使用配置值（241 左侧）', async () => {
    h.settings = { webConsole: { token: MASTER }, download: { defaultDir: '/custom/download-root' } }
    const host = makeHost()
    host.readBody.mockResolvedValue({ uris: ['https://e.com/a.bin'], dir: 'sub' })
    const out = await run(host, makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER }, '{}'))
    expect(out.status).toBe(200)
    expect(JSON.parse(String(out.body))).toMatchObject({ dir: path.resolve('/custom/download-root', 'sub') })
  })

  it('路由内部抛非 Error 时仍按 500 固定文案返回（296）', async () => {
    const host = makeHost()
    host.readBody.mockResolvedValue({ uris: ['https://e.com/a.bin'] })
    h.rpc.mockRejectedValue('rpc exploded')
    const out = await run(host, makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER }, '{}'))
    expect(out.status).toBe(500)
    expect(JSON.parse(String(out.body))).toMatchObject({ ok: false, error: 'Internal server error' })
    expect(host.loggedErrors).toHaveLength(1)
    expect(host.records[host.records.length - 1]).toMatchObject({ action: 'error', detail: 'Internal server error' })
  })

  it('Host 缺失/畸形返回 400 invalid_host（79）', async () => {
    const host = makeHost()
    const noHost = await run(host, makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER, host: '' }))
    expect(noHost.status).toBe(400)
    expect(JSON.parse(String(noHost.body))).toMatchObject({ code: 'invalid_host' })

    const badHost = await run(host, makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER, host: 'bad host' }))
    expect(badHost.status).toBe(400)
  })

  it('POST /api/session 且 handleSession 返回 false 时继续走路由并 404（152）', async () => {
    const host = makeHost({ handleSession: vi.fn(async () => false) })
    const out = await run(host, makeReq('POST', '/api/session', {}, '{}'))
    expect(out.status).toBe(404)
    expect(JSON.parse(String(out.body))).toMatchObject({ error: 'Not found' })
  })

  it('POST /api/session 缺 Content-Type 返回 415（54）', async () => {
    const host = makeHost()
    const out = await run(host, makeReq('POST', '/api/session', { 'content-type': '' }, '{}'))
    expect(out.status).toBe(415)
    expect(JSON.parse(String(out.body))).toMatchObject({ code: 'unsupported_media_type' })
  })

  it('请求缺少 url/method/remoteAddress 时按根路径处理并 404（72/96/155）', async () => {
    const host = makeHost()
    const req = { method: undefined, url: undefined, headers: { host: '127.0.0.1:6802' }, socket: {} } as unknown as IncomingMessage
    const out = await run(host, req)
    expect(out.status).toBe(404)
  })

  it('IP 白名单拒绝时先返回 403（72）', async () => {
    const host = makeHost()
    const out = await run(host, makeReq('GET', '/api/status', { authorization: 'Bearer ' + MASTER }, undefined, '10.9.9.9'), ['192.168.0.0/24'])
    expect(out.status).toBe(403)
    expect(host.records[0]).toMatchObject({ action: 'deny', detail: 'IP 不在白名单' })
  })
})
