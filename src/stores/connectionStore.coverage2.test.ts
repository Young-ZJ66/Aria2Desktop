import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const h = vi.hoisted(() => {
  class FakeAria2Service {
    static instances: FakeAria2Service[] = []
    static ctorThrows = false
    static versionRejects: unknown = null
    readonly config: any
    constructor(config: any) {
      if (FakeAria2Service.ctorThrows) throw new Error('ctor failed')
      this.config = config
      FakeAria2Service.instances.push(this)
    }
    async connect(): Promise<void> {}
    getVersion(): Promise<{ version: string }> {
      if (FakeAria2Service.versionRejects !== null) return Promise.reject(FakeAria2Service.versionRejects)
      return Promise.resolve({ version: '1.37.0' })
    }
    on(): void {}
    disconnect(): void {}
  }
  return {
    FakeAria2Service,
    settings: {
      aria2: { host: 'localhost', port: 6800, protocol: 'http', secret: '', path: '/jsonrpc' },
      connectionProfiles: [
        { id: 'default', name: '', config: { host: 'localhost', port: 6800, protocol: 'http', secret: '', path: '/jsonrpc' } },
        { id: 'backup', name: '', config: { host: 'localhost', port: 6812, protocol: 'http', secret: '', path: '/jsonrpc' } }
      ],
      activeProfileId: 'default'
    } as Record<string, any>,
    updateSettings: vi.fn(async () => {}),
    clearTasks: vi.fn(),
    clearCache: vi.fn(),
    loadGlobalOptions: vi.fn(async () => {})
  }
})

vi.mock('@/services/aria2Service', () => ({ Aria2Service: h.FakeAria2Service }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: () => ({ settings: h.settings, updateSettings: h.updateSettings }) }))
vi.mock('@/stores/taskStore', () => ({ useTaskStore: () => ({ clearTasks: h.clearTasks }) }))
vi.mock('@/stores/statsStore', () => ({ useStatsStore: () => ({ clearCache: h.clearCache, loadGlobalOptions: h.loadGlobalOptions }) }))

const { useConnectionStore } = await import('./connectionStore')

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  h.FakeAria2Service.instances = []
  h.FakeAria2Service.ctorThrows = false
  h.FakeAria2Service.versionRejects = null
  h.settings.aria2 = { host: 'localhost', port: 6800, protocol: 'http', secret: '', path: '/jsonrpc' }
  h.settings.connectionProfiles = [
    { id: 'default', name: '', config: { host: 'localhost', port: 6800, protocol: 'http', secret: '', path: '/jsonrpc' } },
    { id: 'backup', name: '', config: { host: 'localhost', port: 6812, protocol: 'http', secret: '', path: '/jsonrpc' } }
  ]
  h.settings.activeProfileId = 'default'
})
afterEach(() => { vi.unstubAllGlobals() })

describe('connectionStore coverage2：配置回退与持久化', () => {
  it('activeProfileId 无匹配项时 config 回退默认配置', () => {
    const store = useConnectionStore()
    store.activeProfileId = 'missing'
    expect(store.config.host).toBe('localhost')
    expect(store.config.port).toBe(6800)
  })

  it('没有 aria2 设置与预设时迁移默认配置', () => {
    h.settings.aria2 = undefined
    h.settings.connectionProfiles = undefined
    const store = useConnectionStore()
    store.loadProfiles()
    expect(store.profiles).toHaveLength(1)
    expect(store.profiles[0].config.host).toBe('localhost')
  })

  it('持久化时 secret/path 缺省用空串与默认路径', async () => {
    const store = useConnectionStore()
    store.profiles = [{ id: 'p', name: '', config: { host: 'h', port: 1, protocol: 'http' } } as never]
    await store.persistProfiles()
    expect(h.updateSettings).toHaveBeenCalledWith(expect.objectContaining({
      connectionProfiles: [{ id: 'p', name: '', config: { host: 'h', port: 1, protocol: 'http', secret: '', path: '/jsonrpc' } }]
    }))
  })

  it('重命名不存在的预设不写盘', async () => {
    const store = useConnectionStore()
    await store.renameProfile('missing', 'x')
    expect(h.updateSettings).not.toHaveBeenCalled()
  })

  it('删除非当前激活预设不会切换 activeProfileId', async () => {
    const store = useConnectionStore()
    store.loadProfiles()
    const before = store.activeProfileId
    await store.deleteProfile('backup')
    expect(store.activeProfileId).toBe(before)
    expect(store.profiles.map(p => p.id)).toEqual(['default'])
  })

  it('updateActiveConfig 与 updateProfileConfig 对不存在目标安全', async () => {
    const store = useConnectionStore()
    store.activeProfileId = 'missing'
    expect(() => store.updateActiveConfig({ host: 'x' })).not.toThrow()
    await expect(store.updateProfileConfig('missing', { host: 'x' })).resolves.toBeUndefined()
    expect(h.updateSettings).not.toHaveBeenCalled()
  })
})

describe('connectionStore coverage2：连接异常分支', () => {
  it('Aria2Service 构造抛错时连接失败且不崩溃', async () => {
    h.FakeAria2Service.ctorThrows = true
    const store = useConnectionStore()
    await expect(store.connect()).rejects.toThrow('ctor failed')
    expect(store.isConnecting).toBe(false)
  })

  it('getVersion 抛非 Error 时错误信息回退 Connection failed', async () => {
    h.FakeAria2Service.versionRejects = 'raw-version-error'
    const store = useConnectionStore()
    await expect(store.connect()).rejects.toBe('raw-version-error')
    expect(store.connectionError).toBe('Connection failed')
  })

  it('testConnection 对非 Error 异常字符串化', async () => {
    h.FakeAria2Service.versionRejects = 'probe-raw'
    const store = useConnectionStore()
    const result = await store.testConnection({ host: 'h', port: 1, protocol: 'http', secret: '', path: '/jsonrpc' })
    expect(result).toMatchObject({ success: false, error: 'probe-raw' })
  })
})
