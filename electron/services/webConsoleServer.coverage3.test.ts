import { describe, expect, it, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

const h = vi.hoisted(() => ({
  state: {
    settings: {} as Record<string, unknown>,
    statusPromise: null as Promise<Record<string, unknown>> | null,
    logWarn: vi.fn(),
    logError: vi.fn()
  }
}))
const state = h.state

function fakeServer() {
  const s = new EventEmitter() as unknown as Record<string, unknown>
  s.listening = true
  s.listen = (_port: number, _host: string, cb: () => void) => {
    cb()
    return s
  }
  s.close = (cb: () => void) => {
    cb()
    return s
  }
  s.closeIdleConnections = () => undefined
  s.closeAllConnections = () => undefined
  return s
}

vi.mock('electron', () => ({
  app: {
    getVersion: () => '1.5.1',
    getPath: (name: string) => (name === 'userData' ? '' : process.cwd()),
    getLocale: () => 'zh-CN'
  }
}))
vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: state.logWarn, error: state.logError } }))
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return { ...actual, default: { ...actual, createServer: () => fakeServer() }, createServer: () => fakeServer() }
})
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>()
  return { ...actual, default: { ...actual, createServer: () => fakeServer() }, createServer: () => fakeServer() }
})
vi.mock('node:tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:tls')>()
  return { ...actual, default: { ...actual, createSecureContext: () => ({}) }, createSecureContext: () => ({}) }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readFileSync = () => Buffer.from('mock-cert')
  return { ...actual, default: { ...actual, readFileSync }, readFileSync }
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, default: actual, networkInterfaces: () => actual.networkInterfaces(), hostname: () => 'test-machine' }
})
vi.mock('../utils/settingsAccessor', () => ({
  getSettingsFresh: () => state.settings,
  saveSettings: vi.fn()
}))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: vi.fn() }))
vi.mock('../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({}) }))
vi.mock('./http/webConsoleMetrics', () => ({
  buildStatusSnapshot: () => state.statusPromise ?? Promise.resolve({}),
  buildQueueSnapshot: vi.fn(async () => ({}))
}))

const { WebConsoleServer } = await import('./webConsoleServer')

beforeEach(() => {
  state.settings = {}
  state.statusPromise = null
  state.logWarn.mockReset()
  state.logError.mockReset()
})

describe('webConsoleServer coverage3', () => {
  it('settings 缺少 webConsole 时按空配置处理并返回未运行（133 的 ?? 假分支）', async () => {
    state.settings = {}
    const server = new WebConsoleServer() as unknown as { apply: () => Promise<Record<string, unknown>>; token: string }

    expect(await server.apply()).toEqual({ running: false, port: 0, token: '' })
    expect(server.token).toBe('')
  })

  it('statusInflight 被外部替换后 finally 不清空它（386 假分支）', async () => {
    let resolveStatus: (value: Record<string, unknown>) => void = () => undefined
    state.statusPromise = new Promise((resolve) => {
      resolveStatus = resolve
    })
    const server = new WebConsoleServer() as unknown as {
      buildStatusPayload: () => Promise<Record<string, unknown>>
      statusInflight: Promise<unknown> | null
      statusCache: { payload: Record<string, unknown>; expiresAt: number } | null
    }

    const pending = server.buildStatusPayload()
    expect(server.statusInflight).not.toBeNull()
    const swapped = Promise.resolve({ swapped: true })
    server.statusInflight = swapped
    resolveStatus({ original: true })

    await expect(pending).resolves.toEqual({ original: true })
    expect(server.statusInflight).toBe(swapped)
    expect(server.statusCache?.payload).toEqual({ original: true })
  })
})
