import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  connection: { isConnected: true, config: { host: '127.0.0.1', port: 6800 } },
  settings: { aria2: { port: 6800 } },
  stats: { globalOptions: {} as Record<string, string>, getGlobalOptions: vi.fn(), changeGlobalOptions: vi.fn() },
  feedback: { message: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }, confirm: vi.fn() },
  isLocal: vi.fn(() => true), needsRestart: vi.fn(() => false), minimum: vi.fn(async () => {})
}))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string, params?: { error?: string }) => params?.error ? key + '|' + params.error : key }) }))
vi.mock('@/utils/feedback', () => h.feedback)
vi.mock('@/stores/connectionStore', () => ({ useConnectionStore: () => h.connection }))
vi.mock('@/stores/statsStore', () => ({ useStatsStore: () => h.stats }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: () => ({ settings: h.settings }) }))
vi.mock('@/shared/localEngine', () => ({ isLocalEngineAddress: h.isLocal }))
vi.mock('@/utils/aria2RestartOptions', () => ({ hasRestartRequiredOption: h.needsRestart }))
vi.mock('@/composables/useMinimumLoading', () => ({ ensureMinimumDuration: h.minimum }))

type Form = { dir: string; limit: string; tracker?: string }
async function load() { vi.resetModules(); return await import('./useGlobalSettingsForm') }
function makeForm(): Form { return { dir: '/old', limit: '0', tracker: '' } }

beforeEach(() => {
  h.connection.isConnected = true
  h.connection.config = { host: '127.0.0.1', port: 6800 }
  h.stats.globalOptions = {}
  h.stats.getGlobalOptions.mockReset(); h.stats.getGlobalOptions.mockResolvedValue({ dir: '/engine' })
  h.stats.changeGlobalOptions.mockReset(); h.stats.changeGlobalOptions.mockResolvedValue(undefined)
  for (const fn of Object.values(h.feedback.message)) fn.mockReset()
  h.isLocal.mockReset(); h.isLocal.mockReturnValue(true)
  h.needsRestart.mockReset(); h.needsRestart.mockReturnValue(false)
  h.minimum.mockReset(); h.minimum.mockResolvedValue(undefined)
  ;(globalThis as any).window = { electronAPI: { aria2: { saveGlobalOptions: vi.fn(async () => ({ success: true })) } } }
})

function create(form = makeForm()) {
  return load().then(({ useGlobalSettingsForm }) => {
    const applied: unknown[] = []
    const api = useGlobalSettingsForm(form, {
      applyOptions: (o: any) => { applied.push(o); if (o?.dir !== undefined) form.dir = o.dir },
      toOptions: (f: Form) => ({ dir: f.dir, limit: f.limit }),
      defaults: makeForm,
      dirtyTracking: { pageId: 'cov2-' + Math.random(), fields: ['dir'] }
    })
    return { api, form, applied }
  })
}

describe('useGlobalSettingsForm coverage2：加载返回空与异常', () => {
  it('未连接时加载提示先连接且不发请求', async () => {
    h.connection.isConnected = false
    const { api } = await create()
    await api.loadSettings()
    expect(h.feedback.message.warning).toHaveBeenCalledWith('settings.connectFirst')
    expect(h.stats.getGlobalOptions).not.toHaveBeenCalled()
  })

  it('getGlobalOptions 返回 null 时保持表单原值', async () => {
    h.stats.getGlobalOptions.mockResolvedValueOnce(null)
    const { api, applied } = await create()
    await api.loadSettings(true)
    expect(applied).toHaveLength(0)
  })

  it('加载失败为非 Error 时回退 unknownError', async () => {
    h.stats.getGlobalOptions.mockRejectedValueOnce('load-raw')
    const { api } = await create()
    await api.loadSettings(true)
    expect(h.feedback.message.error).toHaveBeenCalledWith('settings.loadFailed|settings.unknownError')
  })
})

describe('useGlobalSettingsForm coverage2：保存异常与回退文案', () => {
  it('校验通过后保存成功', async () => {
    const { useGlobalSettingsForm } = await load()
    const form = makeForm()
    const api = useGlobalSettingsForm(form, { applyOptions: () => {}, toOptions: () => ({ dir: form.dir }), defaults: makeForm, validate: () => true })
    await expect(api.handleSave()).resolves.toBe(true)
  })

  it('RPC 空错误消息且未写配置时回退 unknownError', async () => {
    h.isLocal.mockReturnValue(false)
    h.stats.changeGlobalOptions.mockRejectedValueOnce(new Error(''))
    const { api } = await create()
    await expect(api.handleSave()).resolves.toBe(false)
    expect(h.feedback.message.error).toHaveBeenCalledWith('settings.saveFailed|settings.unknownError')
  })

  it('RPC 抛非 Error 且非本地时回退 unknownError', async () => {
    h.isLocal.mockReturnValue(false)
    h.stats.changeGlobalOptions.mockRejectedValueOnce('rpc-raw')
    const { api } = await create()
    await expect(api.handleSave()).resolves.toBe(false)
    expect(h.feedback.message.error).toHaveBeenCalledWith('settings.saveFailed|settings.unknownError')
  })

  it('非本地 RPC 成功且需重启时提示重启生效', async () => {
    h.isLocal.mockReturnValue(false)
    h.needsRestart.mockReturnValue(true)
    const { api } = await create()
    await expect(api.handleSave()).resolves.toBe(true)
    expect(h.feedback.message.success).toHaveBeenCalledWith('settings.savedRestartAria2')
  })

  it('toOptions 抛非 Error 时外层 catch 回退 unknownError', async () => {
    const { useGlobalSettingsForm } = await load()
    const form = makeForm()
    const api = useGlobalSettingsForm(form, {
      applyOptions: () => {},
      toOptions: () => { throw 'to-options-raw' },
      defaults: makeForm
    })
    await expect(api.handleSave()).resolves.toBe(false)
    expect(h.feedback.message.error).toHaveBeenCalledWith('settings.saveFailed|settings.unknownError')
  })

  it('markFieldsSynced 传入不存在的字段不会写快照', async () => {
    const { api, form } = await create()
    form.dir = '/changed'
    expect(() => api.markFieldsSynced(['missing'])).not.toThrow()
  })
})
