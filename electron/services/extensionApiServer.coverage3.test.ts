import { describe, expect, it, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  removed: 0,
  tokens: [] as Array<Record<string, unknown>>,
  logs: { info: [] as string[], warn: [] as string[], error: [] as string[] }
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? 'C:/userData' : 'C:/tmp')
  }
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({
    info: (message: string) => h.logs.info.push(message),
    warn: (message: string) => h.logs.warn.push(message),
    error: (message: string) => h.logs.error.push(message),
    debug: () => undefined
  })
}))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: () => ({}) }))
vi.mock('../utils/extensionTokenStore', () => ({
  TOKEN_FILE_NAME: 'extension-tokens.json',
  ExtensionTokenStore: class {
    list(): Array<Record<string, unknown>> {
      return h.tokens
    }

    revokeExtension(): number {
      return h.removed
    }

    revoke(): boolean {
      return false
    }

    add(): void {}

    touch(): void {}
  }
}))
vi.mock('./extensionApi/routes', () => ({ handleExtensionRequest: vi.fn() }))

const { ExtensionApiServer } = await import('./extensionApiServer')

function makeServer() {
  return new ExtensionApiServer({
    getAppVersion: () => '1.5.1',
    getEngineProcessInfo: () => ({ isRunning: false }),
    confirmPairing: async () => true,
    sendStreamEvent: () => undefined,
    getServiceEnabled: () => true
  } as never)
}

beforeEach(() => {
  h.removed = 0
  h.tokens = []
  h.logs.info = []
  h.logs.warn = []
  h.logs.error = []
})

describe('extensionApiServer coverage3', () => {
  it('撤销不存在的扩展返回 0 且不记成功日志（126 假分支）', () => {
    const server = makeServer()
    h.removed = 0

    expect(server.revokeExtension('missing-extension')).toBe(0)
    expect(h.logs.info).toEqual([])
    expect(server.isListening()).toBe(false)
  })

  it('版本头为数组时取首项归一化并记录连接（198 的数组分支）', () => {
    const server = makeServer()
    const internals = server as unknown as {
      recordExtensionConnection: (req: unknown) => void
      getExtensionConnection: () => { version: string | null; lastSeenAt: number }
    }

    internals.recordExtensionConnection({ headers: { 'x-extension-version': ['1.2.3'] } })

    expect(internals.getExtensionConnection()).toMatchObject({ version: '1.2.3' })
    expect(internals.getExtensionConnection().lastSeenAt).toBeGreaterThan(0)
    expect(h.logs.info).toHaveLength(1)
  })
})
