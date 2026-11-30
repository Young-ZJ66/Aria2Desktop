import { beforeEach, describe, expect, it, vi } from 'vitest'
import { pathToFileURL } from 'url'

/**
 * ipcSecurity 覆盖率补测：registerSecureHandler / registerSecureListener 的 onError 回调。
 * 既有 ipcSecurity.coverage.test.ts 专测入口解析失败，无法进入 handler，故这里用可解析入口。
 */
const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  mainWindow: null as unknown,
  logError: vi.fn(),
  entryPath: 'C:\\App\\dist\\vue\\index.html'
}))

vi.mock('./logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: state.logError }) }))
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => state.mainWindow },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => state.handlers.set(channel, fn),
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => state.listeners.set(channel, fn)
  }
}))
vi.mock('./appEnv', () => ({ isPackagedApp: true }))
vi.mock('./resolvePaths', () => ({ resolveRendererIndexPath: () => state.entryPath }))

const { registerSecureHandler, registerSecureListener } = await import('./ipcSecurity')

const MAIN = { id: 'main' }
const allowedUrl = pathToFileURL(state.entryPath).toString()
function event(url: string) { return { sender: { getURL: () => url } } }

beforeEach(() => {
  state.handlers.clear()
  state.listeners.clear()
  state.mainWindow = MAIN
  state.logError.mockClear()
})

describe('registerSecureHandler 的异常收敛回调', () => {
  it('异步 handler reject 时记录 channel 日志并返回失败值', async () => {
    registerSecureHandler('async-fail', async () => { throw new Error('async failure') }, {
      getMainWindow: () => MAIN as never,
      failureValue: { success: false, error: 'unauthorized' }
    })
    const result = await state.handlers.get('async-fail')!(event(allowedUrl))
    expect(result).toEqual({ success: false, error: 'unauthorized' })
    expect(state.logError).toHaveBeenCalledTimes(1)
    expect(String(state.logError.mock.calls[0][0])).toContain('async-fail')
  })

  it('同步 handler 抛错时也走 onError', () => {
    registerSecureHandler('sync-fail', () => { throw new Error('sync failure') }, {
      getMainWindow: () => MAIN as never,
      failureValue: ''
    })
    expect(state.handlers.get('sync-fail')!(event(allowedUrl))).toBe('')
    expect(state.logError).toHaveBeenCalledTimes(1)
  })
})

describe('registerSecureListener 的异常收敛回调', () => {
  it('listener 抛错时记录 channel 日志且不向外冒泡', () => {
    registerSecureListener('listener-fail', () => { throw new Error('listener failure') }, {
      getMainWindow: () => MAIN as never
    })
    expect(() => state.listeners.get('listener-fail')!(event(allowedUrl))).not.toThrow()
    expect(state.logError).toHaveBeenCalledTimes(1)
    expect(String(state.logError.mock.calls[0][0])).toContain('listener-fail')
  })

  it('可信来源下 listener 正常执行', () => {
    const listener = vi.fn()
    registerSecureListener('listener-ok', listener, { getMainWindow: () => MAIN as never })
    state.listeners.get('listener-ok')!(event(allowedUrl), 'payload')
    expect(listener).toHaveBeenCalledWith(expect.anything(), 'payload')
  })
})
