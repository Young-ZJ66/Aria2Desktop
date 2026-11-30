import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { LoginLimiter } from './webConsoleRateLimit'

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  saves: [] as unknown[],
  warn: vi.fn()
}))

vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() } }))
vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => h.settings,
  saveSettings: (next: unknown) => {
    h.saves.push(next)
  }
}))

const { handleConsoleSession } = await import('./webConsoleSession')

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
  h.warn.mockReset()
})

describe('webConsoleSession coverage3', () => {
  it('会话数达上限但 entries 为空时跳过淘汰（110 假分支）', async () => {
    h.settings = { webConsole: { token: MASTER } }
    const set = vi.fn()
    const remove = vi.fn(() => true)
    const sessions = {
      size: 100,
      [Symbol.iterator]: function* () {},
      entries: () => [] as Array<[string, Record<string, unknown>]>,
      set,
      delete: remove,
      get: vi.fn(),
      has: vi.fn(() => false)
    }
    const host = makeHost({ sessions, token: MASTER })
    const { done, out } = await login(host, { token: MASTER })

    expect(done).toBe(true)
    expect(out.status).toBe(200)
    expect(out.headers?.['Set-Cookie']).toBeTruthy()
    expect(remove).not.toHaveBeenCalled()
    expect(set).toHaveBeenCalledTimes(1)
    const [id, record] = set.mock.calls[0] as [string, Record<string, unknown>]
    expect(id.length).toBeGreaterThan(0)
    expect(record).toMatchObject({ id, token: MASTER })
    expect(typeof record.expiresAt).toBe('number')
    expect(host.records[host.records.length - 1]).toMatchObject({ action: 'login', success: true })
  })

  it('DELETE 第二次读取 Authorization 为非 Bearer 且无会话 id 时按未认证 401（189-192）', async () => {
    const host = makeHost()
    let reads = 0
    const req = {
      method: 'DELETE',
      headers: {
        get authorization(): string {
          reads += 1
          return reads === 1 ? 'Bearer ' + MASTER : 'Basic abc'
        }
      },
      socket: { remoteAddress: '127.0.0.1' }
    } as unknown as IncomingMessage
    const { res, out } = makeRes()
    const done = await handleConsoleSession(host as never, req, res, '127.0.0.1')

    expect(done).toBe(true)
    expect(reads).toBe(2)
    expect(out.status).toBe(401)
    expect(host.sent).toEqual([{ status: 401, body: { ok: false, error: 'Unauthorized' }, headers: undefined }])
    expect(host.records).toEqual([{ ip: '127.0.0.1', action: 'auth', detail: '/api/session', success: false }])
  })
})
