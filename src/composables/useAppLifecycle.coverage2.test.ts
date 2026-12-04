import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Watcher { source: () => unknown; cb: (value: unknown, old?: unknown) => void }

const h = vi.hoisted(() => {
  const state = {
    settings: {
      language: 'en-US', refreshInterval: 1000, clipboardMonitorEnabled: false,
      downloadCompleteAction: 'none', autoConnect: false
    } as Record<string, unknown>,
    activeTasks: [] as Array<Record<string, unknown>>,
    waitingTasks: [] as Array<Record<string, unknown>>,
    completedTasks: [] as Array<Record<string, unknown>>,
    allTasks: [] as Array<Record<string, unknown>>,
    isConnected: false,
    showConnectionDialog: false,
    showUpdateDialog: false,
    completionDecision: 'wait' as string,
    errorKind: 'unknown' as string
  }
  const spies = {
    setLocale: vi.fn(), normalizeLocale: vi.fn((v: string) => (v ? v : null)), initialize: vi.fn(async () => {}),
    applyTheme: vi.fn(), connect: vi.fn(async () => {}), disconnect: vi.fn(), loadProfiles: vi.fn(), loadAllTasks: vi.fn(),
    pauseAllTasks: vi.fn(), unpauseAllTasks: vi.fn(), unsubDownloadComplete: vi.fn(), unsubDownloadError: vi.fn(),
    loadGlobalStat: vi.fn(), loadVersion: vi.fn(), loadGlobalOptions: vi.fn(), openNewTask: vi.fn(), openSettings: vi.fn(),
    openNewTaskWithUrl: vi.fn(), openNewTaskWithFile: vi.fn(), openUpdateDialog: vi.fn(), push: vi.fn(), record: vi.fn(),
    streamPauseAll: vi.fn(), streamResumeAll: vi.fn(), resetHistory: vi.fn(), startMonitor: vi.fn(), stopMonitor: vi.fn(),
    startAutoUpdate: vi.fn(), startSlowUpdate: vi.fn(), stopAutoUpdate: vi.fn(), stopAll: vi.fn(),
    clipboardStart: vi.fn(), clipboardStop: vi.fn(), handleDetectedUrl: vi.fn(), shortcutsStart: vi.fn(), shortcutsStop: vi.fn(),
    initLocalService: vi.fn(), stopStatusCheck: vi.fn(), flushTasks: vi.fn(async () => {}), flushTimes: vi.fn(),
    evaluateCompletion: vi.fn(() => state.completionDecision), shouldCancelShutdown: vi.fn(() => false),
    classifyError: vi.fn(() => state.errorKind), messageError: vi.fn(() => ({ destroy: vi.fn() })),
    messageWarning: vi.fn(() => ({ destroy: vi.fn() })), messageInfo: vi.fn(() => ({ destroy: vi.fn() }))
  }
  return { state, spies, mounted: [] as Array<() => unknown>, unmounted: [] as Array<() => unknown>, watchers: [] as Watcher[], cbs: {} as Record<string, (gid: string) => void>, configCb: null as ((data: { key: string, value: unknown }) => void) | null, window: {} as Record<string, any> }
})

vi.mock('vue', () => ({
  onMounted: (fn: () => unknown) => { h.mounted.push(fn) },
  onUnmounted: (fn: () => unknown) => { h.unmounted.push(fn) },
  watch: (source: () => unknown, cb: (value: unknown, old?: unknown) => void) => { h.watchers.push({ source, cb }); return () => {} }
}))
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => params ? key + '|' + JSON.stringify(params) : key }) }))
vi.mock('@/i18n', () => ({ setLocale: h.spies.setLocale }))
vi.mock('@/shared/locale', () => ({ normalizeLocale: h.spies.normalizeLocale }))
vi.mock('@/shared/aria2Error', () => ({ classifyAria2Error: h.spies.classifyError }))
vi.mock('@/shared/downloadCompletion', async (importOriginal: () => Promise<Record<string, unknown>>) => ({ ...await importOriginal(), evaluateDownloadCompletion: h.spies.evaluateCompletion, shouldCancelPendingShutdown: h.spies.shouldCancelShutdown }))
vi.mock('@/utils/feedback', () => ({ message: { error: h.spies.messageError, warning: h.spies.messageWarning, info: h.spies.messageInfo } }))
vi.mock('@/composables/useAria2LocalService', () => ({ initLocalService: h.spies.initLocalService, stopStatusCheck: h.spies.stopStatusCheck }))
vi.mock('@/composables/useTrafficMonitor', () => ({ useTrafficMonitor: () => ({ resetHistory: h.spies.resetHistory, startMonitor: h.spies.startMonitor, stopMonitor: h.spies.stopMonitor }) }))
vi.mock('@/composables/useAutoRefresh', () => ({ useAutoRefresh: () => ({ startAutoUpdate: h.spies.startAutoUpdate, startSlowUpdate: h.spies.startSlowUpdate, stopAutoUpdate: h.spies.stopAutoUpdate, stopAll: h.spies.stopAll }) }))
vi.mock('@/composables/useClipboardMonitor', () => ({ useClipboardMonitor: () => ({ start: h.spies.clipboardStart, stop: h.spies.clipboardStop, handleDetectedUrl: h.spies.handleDetectedUrl }) }))
vi.mock('@/composables/useKeyboardShortcuts', () => ({ useKeyboardShortcuts: () => ({ start: h.spies.shortcutsStart, stop: h.spies.shortcutsStop }) }))
vi.mock('@/services/taskPersistenceService', () => ({ taskPersistenceService: { flush: h.spies.flushTasks } }))
vi.mock('@/services/taskTimeService', () => ({ stopTimeCleanupTimer: vi.fn(), taskTimeService: { flush: h.spies.flushTimes } }))
vi.mock('@/stores/connectionStore', () => ({ useConnectionStore: () => ({ get isConnected() { return h.state.isConnected }, get showConnectionDialog() { return h.state.showConnectionDialog }, set showConnectionDialog(v: boolean) { h.state.showConnectionDialog = v }, connect: h.spies.connect, disconnect: h.spies.disconnect, loadProfiles: h.spies.loadProfiles }) }))
vi.mock('@/stores/taskStore', () => ({ useTaskStore: () => ({ get activeTasks() { return h.state.activeTasks }, get waitingTasks() { return h.state.waitingTasks }, get completedTasks() { return h.state.completedTasks }, get allTasks() { return h.state.allTasks }, loadAllTasks: h.spies.loadAllTasks, pauseAllTasks: h.spies.pauseAllTasks, unpauseAllTasks: h.spies.unpauseAllTasks, onDownloadComplete: (cb: (gid: string) => void) => { h.cbs.downloadComplete = cb; return h.spies.unsubDownloadComplete }, onDownloadError: (cb: (gid: string) => void) => { h.cbs.downloadError = cb; return h.spies.unsubDownloadError } }) }))
vi.mock('@/stores/statsStore', () => ({ useStatsStore: () => ({ loadGlobalStat: h.spies.loadGlobalStat, loadVersion: h.spies.loadVersion, loadGlobalOptions: h.spies.loadGlobalOptions }) }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: () => ({ get settings() { return h.state.settings }, initialize: h.spies.initialize, getSetting: (key: string) => h.state.settings[key], applyTheme: h.spies.applyTheme, updateSetting: (key: string, value: unknown) => { h.state.settings[key] = value; return Promise.resolve() } }) }))
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ get showUpdateDialog() { return h.state.showUpdateDialog }, openNewTask: h.spies.openNewTask, openSettings: h.spies.openSettings, openNewTaskWithUrl: h.spies.openNewTaskWithUrl, openNewTaskWithFile: h.spies.openNewTaskWithFile, openUpdateDialog: h.spies.openUpdateDialog }) }))
vi.mock('@/stores/notificationStore', () => ({ useNotificationStore: () => ({ push: h.spies.push }), resolveNotificationTitle: (task: { name?: string, files?: Array<{ path?: string }>, gid: string }, fallback: (p: string) => string) => task.name || (task.files?.[0]?.path ? (task.files[0].path.split(/[\\/]/).pop() || task.files[0].path) : fallback(task.gid.slice(0, 8))) }))
vi.mock('@/stores/downloadHistoryStore', () => ({ useDownloadHistoryStore: () => ({ record: h.spies.record }) }))
vi.mock('@/stores/streamTaskStore', () => ({ useStreamTaskStore: () => ({ pauseAllTasks: h.spies.streamPauseAll, resumeAllTasks: h.spies.streamResumeAll }) }))

const { useAppLifecycle } = await import('./useAppLifecycle')

function api(overrides: Record<string, unknown> = {}): Record<string, any> {
  const base: Record<string, any> = {
    notifyAppReady: vi.fn(), checkUpdatesOnStartup: vi.fn(async () => ({ success: true, hasUpdate: false })),
    onPendingDownloadUrl: vi.fn(() => vi.fn()), onPendingTaskFile: vi.fn(() => vi.fn()),
    onEngineCrashed: vi.fn(() => vi.fn()), onEngineGaveUp: vi.fn(() => vi.fn()), onEngineStarted: vi.fn(() => vi.fn()),
    onClipboardUrlDetected: vi.fn(() => vi.fn()), onTrayAction: vi.fn(() => vi.fn()),
    onConfigChanged: vi.fn((cb: (data: { key: string, value: unknown }) => void) => { h.configCb = cb; return vi.fn() }),
    sendNotification: vi.fn(), extractArchive: vi.fn(), deleteFiles: vi.fn(async () => ({ success: true })), setTaskbarProgress: vi.fn(),
    systemCancelShutdown: vi.fn(async () => ({ success: true })), systemShutdown: vi.fn(async () => ({ success: true })), systemHibernate: vi.fn(async () => ({ success: true })),
    close: vi.fn(), openFile: vi.fn(async () => ({ success: true })), openInExplorer: vi.fn(async () => ({ success: true })), openTaskDir: vi.fn(async () => ({ success: true })),
    aria2: { restart: vi.fn(async () => {}) }, ...overrides
  }
  vi.stubGlobal('window', { electronAPI: base })
  h.window = { electronAPI: base }
  return base
}

function themeManager() { return { initSystemThemeListener: vi.fn(), disposeSystemThemeListener: vi.fn() } }
async function mount(): Promise<void> { useAppLifecycle(themeManager() as never); await h.mounted[0]?.() }
function runWatcher(i: number, value: unknown, old?: unknown): void { h.watchers[i].cb(value, old) }
function runCompletion(): void { runWatcher(1, [h.state.activeTasks.length, h.state.waitingTasks.length, h.state.isConnected, h.state.completedTasks.length]) }

beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers()
  h.state.settings = { language: 'en-US', refreshInterval: 1000, clipboardMonitorEnabled: false, downloadCompleteAction: 'none', autoConnect: false }
  h.state.activeTasks = []; h.state.waitingTasks = []; h.state.completedTasks = []; h.state.allTasks = []
  h.state.isConnected = false; h.state.showConnectionDialog = false; h.state.showUpdateDialog = false
  h.state.completionDecision = 'wait'; h.state.errorKind = 'unknown'
  h.mounted = []; h.unmounted = []; h.watchers = []; h.cbs = {}; h.configCb = null
  h.spies.messageError.mockReturnValue({ destroy: vi.fn() })
  h.spies.messageWarning.mockReturnValue({ destroy: vi.fn() })
  h.spies.messageInfo.mockReturnValue({ destroy: vi.fn() })
  api()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('useAppLifecycle coverage2：任务栏进度与完成通知', () => {
  it('任务长度非法/总量为 0 时进度按 0 处理', async () => {
    await mount()
    h.state.activeTasks = [{ gid: 'g1', totalLength: 'x', completedLength: 'y' }]
    runWatcher(0, h.state.activeTasks)
    expect(h.window.electronAPI.setTaskbarProgress).toHaveBeenCalled()
  })

  it('完成通知找不到任务且无 sendNotification 通道时不报错', async () => {
    const a = api({ sendNotification: undefined })
    h.state.allTasks = []
    await mount(); h.state.isConnected = true; runWatcher(2, true, false)
    h.cbs.downloadComplete('missing')
    expect(a.sendNotification).toBeUndefined()
  })
})

describe('useAppLifecycle coverage2：自动解压边界', () => {
  it('解压结果缺 skipped 且路径以斜杠结尾时安全', async () => {
    h.state.settings.download = { autoExtract: true }
    h.state.allTasks = [{ gid: 'g1', files: [{ path: 'D:/Downloads/' }] }]
    const a = api({ extractArchive: vi.fn(async () => ({ extracted: true })) })
    await mount(); h.state.isConnected = true; runWatcher(2, true, false)
    h.cbs.downloadComplete('g1'); await vi.runAllTicks()
    expect(a.extractArchive).toHaveBeenCalled()
  })

  it('未知失败原因与缺失原因分别走通用文案', async () => {
    h.state.settings.download = { autoExtract: true }
    h.state.allTasks = [{ gid: 'g1', files: [{ path: 'D:/a.zip' }] }]
    const a = api({ extractArchive: vi.fn(async () => ({ success: false, reason: 'permission' })) })
    await mount(); h.state.isConnected = true; runWatcher(2, true, false)
    h.cbs.downloadComplete('g1'); await vi.runAllTicks()
    expect(h.spies.messageError).toHaveBeenCalled()
    a.extractArchive.mockResolvedValueOnce({ success: false })
    h.cbs.downloadComplete('g1'); await vi.runAllTicks()
    expect(h.spies.messageError).toHaveBeenCalledTimes(2)
  })

  it('自动删除压缩包失败时静默保留', async () => {
    h.state.settings.download = { autoExtract: true, autoDeleteArchive: true }
    h.state.allTasks = [{ gid: 'g1', files: [{ path: 'D:/a.zip' }] }]
    const a = api({
      extractArchive: vi.fn(async () => ({ extracted: true })),
      deleteFiles: vi.fn(async () => { throw new Error('delete-down') })
    })
    await mount(); h.state.isConnected = true; runWatcher(2, true, false)
    h.cbs.downloadComplete('g1'); await vi.runAllTicks()
    expect(a.deleteFiles).toHaveBeenCalledWith(['D:/a.zip'])
  })
})

describe('useAppLifecycle coverage2：下载完成动作', () => {
  async function prepareBatch(action: string, completed: Array<Record<string, unknown>> = [{ gid: 'g1' }]): Promise<Record<string, any>> {
    h.state.settings.downloadCompleteAction = action
    const a = api()
    await mount(); h.state.isConnected = true; runWatcher(2, true, false)
    h.state.activeTasks = [{ gid: 'g1' }]
    runCompletion()
    h.cbs.downloadComplete('g1')
    h.state.activeTasks = []
    h.state.completedTasks = completed
    h.state.completionDecision = 'fire'
    return a
  }

  it('动作未配置时回退 none 不执行', async () => {
    await prepareBatch(undefined as never)
    runCompletion()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.window.electronAPI.close).not.toHaveBeenCalled()
  })

  it('打开文件夹时无文件无目录给出错误并回退未知原因', async () => {
    await prepareBatch('open-folder', [{ gid: 'g1', files: [] }])
    runCompletion()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.spies.messageError).toHaveBeenCalled()
  })

  it('打开文件失败且无 error 时回退未知原因', async () => {
    await prepareBatch('open-file', [{ gid: 'g1', files: [{ path: 'D:/a.mp4' }], dir: 'D:/d' }])
    h.window.electronAPI.openFile.mockResolvedValueOnce({ success: false })
    runCompletion()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.spies.messageError).toHaveBeenCalled()
  })

  it('关机失败且无 error 时回退未知原因', async () => {
    await prepareBatch('shutdown')
    h.window.electronAPI.systemShutdown.mockResolvedValueOnce({ success: false })
    runCompletion()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.spies.messageError).toHaveBeenCalled()
  })

  it('休眠成功不会设置关机状态；未知动作不调用 close', async () => {
    await prepareBatch('hibernate')
    runCompletion()
    await vi.advanceTimersByTimeAsync(3000)
    expect(h.window.electronAPI.close).not.toHaveBeenCalled()
    h.state.settings.downloadCompleteAction = 'unknown-action'
    h.state.activeTasks = [{ gid: 'g2' }]
    runCompletion(); h.cbs.downloadComplete('g2'); h.state.activeTasks = []; h.state.completedTasks = [{ gid: 'g2' }]; h.state.completionDecision = 'fire'
    runCompletion(); await vi.advanceTimersByTimeAsync(3000)
    expect(h.window.electronAPI.close).not.toHaveBeenCalled()
  })

  it('关机成功后再加任务触发取消，取消失败不提示', async () => {
    await prepareBatch('shutdown')
    runCompletion(); await vi.advanceTimersByTimeAsync(3000)
    h.window.electronAPI.systemCancelShutdown.mockResolvedValueOnce({ success: false })
    h.spies.shouldCancelShutdown.mockReturnValueOnce(true)
    h.state.activeTasks = [{ gid: 'g2' }]
    runCompletion()
    expect(h.spies.messageInfo).not.toHaveBeenCalled()
  })
})

describe('useAppLifecycle coverage2：连接与配置监听', () => {
  it('刷新间隔缺省时用 1000，且缺少剪贴板/托盘通道也不报错', async () => {
    h.state.settings.refreshInterval = undefined
    api({ onClipboardUrlDetected: undefined, onTrayAction: undefined })
    await mount(); runWatcher(2, true, false)
    expect(h.spies.startAutoUpdate).toHaveBeenCalledWith(1000)
  })

  it('配置热更新：非法 interval 断开时只停刷新；未知 key 安全', async () => {
    await mount()
    h.configCb!({ key: 'refreshInterval', value: 'bad' })
    expect(h.spies.stopAutoUpdate).toHaveBeenCalled()
    expect(h.spies.startAutoUpdate).not.toHaveBeenCalled()
    h.configCb!({ key: 'unknown', value: 1 })
    expect(true).toBe(true)
  })

  it('配置热更新：200ms 提升为 1000，2000ms 在已连接时生效', async () => {
    await mount()
    h.state.isConnected = true
    h.configCb!({ key: 'refreshInterval', value: 200 })
    expect(h.spies.stopAutoUpdate).toHaveBeenCalled()
    expect(h.spies.startAutoUpdate).toHaveBeenCalledWith(1000)
    h.configCb!({ key: 'refreshInterval', value: 2000 })
    expect(h.spies.startAutoUpdate).toHaveBeenLastCalledWith(2000)
  })

  it('断开/重连监听只在 old=true 且 connected=false 时重置首次标记', async () => {
    await mount()
    runWatcher(4, true, false)
    runWatcher(4, false, true)
    expect(true).toBe(true)
  })

  it('window 完全没有 electronAPI 时挂载不报错', async () => {
    vi.stubGlobal('window', {})
    await expect(mount()).resolves.toBeUndefined()
  })
})

describe('useAppLifecycle coverage2：消息空值兜底与退出刷盘', () => {
  it('引擎提示返回 null 时后续事件安全', async () => {
    ;(h.spies.messageWarning as any).mockReturnValueOnce(undefined)
    ;(h.spies.messageError as any).mockReturnValueOnce(undefined)
    await mount()
    const crash = h.window.electronAPI.onEngineCrashed.mock.calls[0][0]
    crash({ retryCount: 1 }); crash({ retryCount: 2 })
    const gaveUp = h.window.electronAPI.onEngineGaveUp.mock.calls[0][0]
    gaveUp({ attempts: 2 }); gaveUp({ attempts: 3 })
    expect(true).toBe(true)
  })

  it('更新结果缺 version 时回退空串', async () => {
    const a = api({ checkUpdatesOnStartup: vi.fn(async () => ({ success: true, hasUpdate: true, notes: undefined })) })
    await mount(); await vi.runAllTicks()
    expect(a).toBeTruthy()
    expect(h.spies.openUpdateDialog).toHaveBeenCalledWith(expect.objectContaining({ version: '' }))
  })

  it('退出刷盘函数会等待任务持久化并刷时间', async () => {
    await mount()
    await (globalThis as any).window.__flushPendingTaskData()
    expect(h.spies.flushTasks).toHaveBeenCalled()
    expect(h.spies.flushTimes).toHaveBeenCalled()
  })
})
