import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as path from 'node:path'
import type { IncomingMessage } from 'node:http'

const h = vi.hoisted(() => ({
  calls: 0,
  settings: {} as Record<string, unknown>,
  rpc: vi.fn(),
  downloads: '/tmp/aria2-downloads'
}))

vi.mock('electron', () => ({ app: { getPath: (name: string) => (name === 'downloads' ? h.downloads : process.cwd()) } }))
vi.mock('../../utils/aria2Rpc', () => ({ callAria2Rpc: h.rpc }))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800 }) }))
vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => {
    h.calls += 1
    return h.calls === 2 ? undefined : h.settings
  }
}))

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

function makeReq(method: string, url: string, headers: Record<string, string> = {}, body?: string) {
  const req: Record<string, unknown> = {
    method,
    url,
    headers: { host: '127.0.0.1:6802', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    socket: { remoteAddress: '127.0.0.1' }
  }
  if (body !== undefined) req.bodyText = body
  return req as unknown as IncomingMessage
}

function makeHost() {
  const host = {
    presentedCredential: vi.fn(() => ({ token: MASTER, sessionId: null })),
    isAllowedHostHeader: vi.fn(() => true),
    forwardedHostHeader: vi.fn(() => null),
    handleSession: vi.fn(async () => true),
    touchToken: vi.fn(),
    rateLimit: vi.fn(() => 0),
    buildStatusPayload: vi.fn(async () => ({})),
    buildQueuePayload: vi.fn(async () => ({})),
    attachEventStream: vi.fn(),
    ensureAuditLoaded: vi.fn(),
    auditLog: [] as unknown[],
    readBody: vi.fn(async () => ({})),
    sent: [] as { status: number; body: Record<string, unknown>; headers?: Record<string, string> }[],
    records: [] as { ip: string; action: string; detail: string; success: boolean }[],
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
    logError: vi.fn()
  }
  return host
}

async function run(host: ReturnType<typeof makeHost>, req: IncomingMessage) {
  const { res, out } = makeRes()
  await handleConsoleRequest(host as never, req, res, [])
  return out
}

beforeEach(() => {
  h.calls = 0
  h.settings = { webConsole: { token: MASTER } }
  h.rpc.mockReset()
  h.rpc.mockResolvedValue('gid-1')
})

describe('webConsoleRoutes coverage3', () => {
  it('创建任务时 createSettings 返回 undefined，下载根回落到 app.getPath(downloads)（241 的 ?? 假分支）', async () => {
    const host = makeHost()
    host.readBody.mockResolvedValue({ uris: ['https://e.com/a.bin'], dir: 'sub' })

    const out = await run(host, makeReq('POST', '/api/tasks', { authorization: 'Bearer ' + MASTER }, '{}'))

    expect(h.calls).toBe(2)
    expect(out.status).toBe(200)
    expect(h.rpc).toHaveBeenCalledWith(expect.objectContaining({
      method: 'aria2.addUri',
      params: [['https://e.com/a.bin'], { dir: path.resolve(h.downloads, 'sub') }]
    }))
    expect(JSON.parse(String(out.body))).toMatchObject({ gid: 'gid-1', dir: path.resolve(h.downloads, 'sub') })
    expect(host.records[host.records.length - 1]).toMatchObject({ action: 'add', success: true })
  })
})
