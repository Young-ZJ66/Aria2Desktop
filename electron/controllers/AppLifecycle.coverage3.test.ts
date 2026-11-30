/**
 * AppLifecycle 补测：非 Error 异常、端口回退、英文文案、对话框越界响应与无窗口刷新转发。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  notificationShow: vi.fn(),
  openPath: vi.fn(async (_dir: string) => ''),
  logFilePaths: vi.fn(() => ({ file: 'C:/logs/app.log', dir: 'C:/logs' })),
  settings: { minimizeToTray: false, aria2: { port: 6800 } } as Record<string, unknown>,
  settingsThrows: false,
  locale: 'zh' as 'zh' | 'en',
  notificationSupported: true,
  notificationThrows: false,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  watchers: new Map<string, (newValue: unknown, oldValue: unknown) => void>()
}))

vi.mock('electron', () => ({
  dialog: { showMessageBox: (...args: unknown[]) => mocks.showMessageBox(...args) },
  shell: { openPath: (dir: string) => mocks.openPath(dir) },
  Notification: class {
    static isSupported(): boolean {
      return mocks.notificationSupported
    }
    constructor(public options: unknown) {}
    show(): void {
      if (mocks.notificationThrows) throw new Error('notification backend down')
      mocks.notificationShow(this.options)
    }
  }
}))

vi.mock('../utils/logger', () => ({
  createLogger: () => mocks.log,
  getLogFilePaths: () => mocks.logFilePaths()
}))

vi.mock('../utils/settingsAccessor', () => ({
  getSettings: () => {
    if (mocks.settingsThrows) throw new Error('settings unreadable')
    return mocks.settings
  }
}))

vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => mocks.locale }))

vi.mock('../utils/ConfigWatcher', () => ({
  ConfigWatcher: class {
    watch(key: string, cb: (newValue: unknown, oldValue: unknown) => void): void {
      mocks.watchers.set(key, cb)
    }
    unwatchAll(): void {
      mocks.watchers.clear()
    }
  }
}))

vi.mock('./WindowController', () => ({ WindowController: class {} }))
vi.mock('./TrayController', () => ({ TrayController: class {} }))
vi.mock('./Aria2Controller', () => ({ Aria2Controller: class {} }))
vi.mock('./IpcController', () => ({ IpcController: class {} }))

import { AppLifecycle } from './AppLifecycle'

function makeHarness(overrides: { aria2Initialize?: () => Promise<void> } = {}) {
  const webContents = { send: vi.fn() }
  const mainWindow = { webContents, isDestroyed: () => false }
  const windowController = {
    createWindow: vi.fn(() => mainWindow),
    getMainWindow: vi.fn((): typeof mainWindow | null => mainWindow),
    show: vi.fn(),
    hide: vi.fn(),
    setWindowTheme: vi.fn(),
    isRendererContentReady: vi.fn(() => true)
  }
  const trayController = { createTray: vi.fn(), destroy: vi.fn(), getTray: vi.fn(() => null) }
  const aria2Controller = {
    initialize: vi.fn(overrides.aria2Initialize ?? (async () => {})),
    stop: vi.fn(async () => true)
  }
  const ipcController = { registerHandlers: vi.fn(), shutdown: vi.fn() }
  const store = { get: vi.fn(), onDidChange: vi.fn(), set: vi.fn() }

  const lifecycle = new AppLifecycle(
    store as never,
    windowController as never,
    trayController as never,
    aria2Controller as never,
    ipcController as never
  )

  return { lifecycle, windowController, trayController, aria2Controller, ipcController, mainWindow }
}

const originalArgv = [...process.argv]

beforeEach(() => {
  mocks.showMessageBox.mockReset()
  mocks.notificationShow.mockReset()
  mocks.openPath.mockReset()
  mocks.openPath.mockResolvedValue('')
  mocks.settings = { minimizeToTray: false, aria2: { port: 6800 } }
  mocks.settingsThrows = false
  mocks.locale = 'zh'
  mocks.notificationSupported = true
  mocks.notificationThrows = false
  mocks.watchers.clear()
  for (const fn of Object.values(mocks.log)) fn.mockReset()
})

afterEach(() => {
  process.argv = [...originalArgv]
})

describe('AppLifecycle 补测：异常与文案边界', () => {
  it('引擎抛非 Error 时用 String 转换并继续弹出对话框', async () => {
    process.argv = [...originalArgv]
    const h = makeHarness({
      aria2Initialize: async () => {
        throw 'plain-string-failure'
      }
    })
    mocks.showMessageBox.mockResolvedValue({ response: 2 })

    await h.lifecycle.initialize()

    const args = mocks.showMessageBox.mock.calls[0][0] as { detail: string }
    expect(args.detail).toContain('plain-string-failure')
    expect(h.aria2Controller.initialize).toHaveBeenCalledTimes(1)
  })

  it('设置里的端口超出范围时提示使用「当前端口」而不是非法数字', async () => {
    process.argv = [...originalArgv]
    mocks.settings = { minimizeToTray: false, aria2: { port: 70000 } }
    const h = makeHarness({
      aria2Initialize: async () => {
        throw new Error('请检查该端口是否被其它程序占用')
      }
    })
    mocks.showMessageBox.mockResolvedValue({ response: 3 })

    await h.lifecycle.initialize()

    const args = mocks.showMessageBox.mock.calls[0][0] as { detail: string }
    expect(args.detail).toContain('当前端口')
    expect(args.detail).not.toContain('70000')
  })

  it('英文界面使用英文标题/正文，且对话框返回越界索引时回退 continue', async () => {
    process.argv = [...originalArgv]
    mocks.locale = 'en'
    const h = makeHarness({
      aria2Initialize: async () => {
        throw new Error('boom')
      }
    })
    mocks.showMessageBox.mockResolvedValue({ response: 99 })

    await expect(h.lifecycle.initialize()).resolves.toBeUndefined()

    const args = mocks.showMessageBox.mock.calls[0][0] as {
      title: string
      message: string
      detail: string
      buttons: string[]
    }
    expect(args.title).toBe('Aria2 failed to start')
    expect(args.message).toBe('The Aria2 download engine failed to start')
    expect(args.detail).toContain('Suggested next step:')
    expect(args.buttons[0]).toBe('Retry')
    expect(h.aria2Controller.initialize).toHaveBeenCalledTimes(1)
  })

  it('英文界面下引擎放弃重启通知使用英文且保留次数', () => {
    process.argv = [...originalArgv]
    mocks.locale = 'en'
    const h = makeHarness()

    h.lifecycle.notifyEngineGaveUp(4)

    const options = mocks.notificationShow.mock.calls[0][0] as { title: string; body: string }
    expect(options.title).toBe('Aria2 engine stopped auto-restarting')
    expect(options.body).toContain('failed to restart 4 times')
  })

  it('刷新间隔变更时没有主窗口则不发送配置事件', async () => {
    process.argv = [...originalArgv]
    const h = makeHarness()
    await h.lifecycle.initialize()
    h.windowController.getMainWindow.mockReturnValue(null)

    mocks.watchers.get('settings.refreshInterval')?.(5000, 1000)

    expect(h.mainWindow.webContents.send).not.toHaveBeenCalledWith('config:changed', {
      key: 'refreshInterval',
      value: 5000
    })
  })
})
