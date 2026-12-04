import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => {
  const state = {
    clipboardText: '',
    clipboardWrites: [] as string[],
    proxyValue: 'DIRECT',
    notifications: [] as { title: string; body: string }[],
    notificationSupported: true,
    sanitizeSettings: (value: unknown) => value,
    saved: [] as unknown[],
    storeSet: vi.fn(),
    rpcResult: {} as Record<string, unknown>,
    rpcThrows: null as unknown,
    exists: false,
    copyCalls: [] as { from: string; to: string }[],
    hasWindow: true,
    extensionServer: null as any,
    logs: [] as unknown[][]
  }
  return { state }
})
const { state } = h

vi.mock('electron', () => ({
  app: {
    getVersion: () => '9.9.9',
    getPath: (name: string) => (name === 'downloads' ? 'E:/downloads' : 'E:/userData')
  },
  dialog: {
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })),
    showOpenDialog: vi.fn(async () => ({ canceled: true }))
  },
  Notification: class FakeNotification {
    static isSupported() { return state.notificationSupported }
    constructor(public options: { title: string; body: string }) { state.notifications.push(options) }
    show = vi.fn()
    on = vi.fn()
  },
  clipboard: {
    readText: () => state.clipboardText,
    writeText: (text: string) => { state.clipboardWrites.push(text) }
  },
  session: { defaultSession: { resolveProxy: vi.fn(async () => state.proxyValue) } }
}))

vi.mock('fs', () => ({
  existsSync: () => state.exists,
  promises: { copyFile: vi.fn(async (from: string, to: string) => { state.copyCalls.push({ from, to }) }) }
}))

vi.mock('../../utils/secretCipher', () => ({ isSecretEncryptionAvailable: () => true }))
vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => ({}),
  saveSettings: (next: unknown) => { state.saved.push(next) }
}))
vi.mock('../../utils/settingsSync', () => ({
  applySettingsImport: vi.fn(), buildSettingsExport: vi.fn(), normalizeImportedEngineSettings: vi.fn()
}))
vi.mock('../../utils/ipcInputValidation', () => ({
  sanitizeSettingsInput: (value: unknown) => state.sanitizeSettings(value),
  sanitizeTaskSourcesInput: (value: unknown) => value,
  sanitizeWindowStateInput: (value: unknown) => value
}))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800 }) }))
vi.mock('../../utils/aria2Rpc', () => ({
  callAria2Rpc: vi.fn(async () => {
    if (state.rpcThrows !== null) throw state.rpcThrows
    return state.rpcResult
  })
}))
vi.mock('../../services/upnpService', () => ({ upnpService: { reconcile: vi.fn(async () => undefined) } }))
vi.mock('../../services/webConsoleServer', () => ({
  webConsoleServer: { getStatus: vi.fn(), apply: vi.fn(), createPairingCode: vi.fn() }
}))
vi.mock('../../utils/ipGeo', () => ({ lookupPeerLocations: vi.fn(async () => ({})) }))
vi.mock('../../services/engineShutdownService', () => ({ performRestartAndInstall: vi.fn() }))
vi.mock('../../services/autoLaunch', () => ({ getAutoLaunchEnabled: () => false, setAutoLaunchEnabled: vi.fn() }))
vi.mock('./shared', () => ({
  ALLOWED_STORE_KEYS: new Set(['settings', 'windowState', 'taskSources', 'futureKey']),
  PROXY_PROBE_URLS: ['http://probe.invalid/'],
  notifyEngineRestartRequired: vi.fn(),
  runSystemCommand: vi.fn(async () => undefined),
  logger: {
    info: (...args: unknown[]) => state.logs.push(args),
    warn: (...args: unknown[]) => state.logs.push(args),
    error: (...args: unknown[]) => state.logs.push(args),
    debug: (...args: unknown[]) => state.logs.push(args)
  }
}))

import { registerAppHandlers } from './appHandlers'

function register() {
  const handlers = new Map<string, (event: unknown, ...args: any[]) => any>()
  const listeners = new Map<string, (event: unknown, ...args: any[]) => any>()
  const ctx: any = {
    windowController: {
      getMainWindow: () => (state.hasWindow ? { id: 1 } : null),
      show: vi.fn(),
      setWindowTheme: vi.fn(),
      setTaskbarProgress: vi.fn()
    },
    trayController: { createTray: vi.fn(), destroy: vi.fn(), getTray: () => null },
    aria2Controller: {
      applyImportedSettings: vi.fn(async () => ({ changed: [], requiresRestart: false })),
      saveSession: vi.fn(),
      requestShutdownAndWait: vi.fn(),
      restartEngine: vi.fn()
    },
    updateController: { checkForUpdates: vi.fn(), checkForUpdatesOnStartup: vi.fn(), downloadUpdate: vi.fn(), restartAndInstall: vi.fn() },
    store: { get: vi.fn(), set: state.storeSet },
    pluginManager: {},
    pluginMarket: {},
    getMainWindow: () => (state.hasWindow ? { id: 1 } : null),
    getExtensionConnection: () => null,
    getExtensionApiServer: () => state.extensionServer,
    setHistoryDatabase: vi.fn(),
    getHistoryDatabase: () => null,
    handle: (channel: string, handler: (event: unknown, ...args: any[]) => any) => handlers.set(channel, handler),
    listen: (channel: string, listener: (event: unknown, ...args: any[]) => any) => listeners.set(channel, listener)
  }
  registerAppHandlers(ctx)
  return { handlers, listeners }
}

beforeEach(() => {
  state.clipboardText = ''
  state.clipboardWrites.length = 0
  state.proxyValue = 'DIRECT'
  state.notifications.length = 0
  state.notificationSupported = true
  state.sanitizeSettings = (value: unknown) => value
  state.saved.length = 0
  state.storeSet.mockClear()
  state.rpcResult = {}
  state.rpcThrows = null
  state.exists = false
  state.copyCalls.length = 0
  state.hasWindow = true
  state.logs.length = 0
})

describe('appHandlers 补测：空值与异常类型边界', () => {
  it('剪贴板读取为空与写入 undefined 时使用空串兜底', () => {
    const { handlers } = register()
    state.clipboardText = ''
    expect(handlers.get('read-clipboard')!({})).toBe('')
    handlers.get('write-clipboard')!({}, undefined)
    expect(state.clipboardWrites).toEqual([''])
  })

  it('系统代理格式无法解析时直接使用原始代理串', async () => {
    const { handlers } = register()
    state.proxyValue = 'FALLBACK 1.2.3.4:8080'
    expect(await handlers.get('detect-system-proxy')!({})).toEqual({
      success: true,
      proxy: 'http://FALLBACK 1.2.3.4:8080'
    })
  })

  it('通知正文非字符串时按空正文发送', () => {
    const { handlers } = register()
    handlers.get('send-notification')!({}, '标题', 123)
    expect(state.notifications).toEqual([{ title: '标题', body: '', silent: false }])
  })

  it('store 写入抛出非 Error 时转成字符串错误', () => {
    const { handlers } = register()
    state.sanitizeSettings = () => { throw 'sanitize-string' }
    expect(handlers.get('set-store-value')!({}, 'settings', {})).toEqual({ success: false, error: 'sanitize-string' })
  })

  it('白名单内尚无专属处理的键不写入 store 且返回成功', () => {
    const { handlers } = register()
    expect(handlers.get('set-store-value')!({}, 'futureKey', 1)).toEqual({ success: true })
    expect(state.storeSet).not.toHaveBeenCalled()
  })

  it('torrent 状态缺少 dir 时按空目录拼接路径并返回 metadata_not_saved', async () => {
    const { handlers } = register()
    state.rpcResult = { infoHash: 'abc' }
    state.exists = false
    expect(await handlers.get('export-task-torrent')!({}, '0123456789abcdef')).toEqual({
      success: false,
      error: 'metadata_not_saved'
    })
  })

  it('torrent 导出在无主窗口时返回 canceled', async () => {
    const { handlers } = register()
    state.rpcResult = { infoHash: 'abc', dir: 'E:/downloads' }
    state.exists = true
    state.hasWindow = false
    expect(await handlers.get('export-task-torrent')!({}, '0123456789abcdef')).toEqual({
      success: false,
      canceled: true
    })
  })

  it('torrent 导出抛出非 Error 时转成字符串错误', async () => {
    const { handlers } = register()
    state.rpcThrows = 'rpc-string'
    expect(await handlers.get('export-task-torrent')!({}, '0123456789abcdef')).toEqual({
      success: false,
      error: 'rpc-string'
    })
  })

  it('生成 Web 控制台配对码后原样返回', async () => {
    const { webConsoleServer } = await import('../../services/webConsoleServer')
    ;(webConsoleServer.createPairingCode as ReturnType<typeof vi.fn>).mockReturnValue({ code: '123456', expiresAt: 1 })
    const { handlers } = register()
    expect(handlers.get('web-console-pairing-code')!({})).toEqual({ code: '123456', expiresAt: 1 })
  })

  it('extension-revoke 在扩展服务器抛错时返回 0', async () => {
    const { handlers } = register()
    state.extensionServer = { revokeExtension: () => { throw new Error('boom') } }
    try {
      await expect(handlers.get('extension-revoke')!({}, 'ext-1')).resolves.toBe(0)
    } finally {
      state.extensionServer = null
    }
  })
})
