import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string, params?: Record<string, unknown>) => params ? key + '|' + JSON.stringify(params) : key })
}))
vi.mock('@/utils/feedback', () => ({
  message: { error: vi.fn(), warning: vi.fn(), success: vi.fn() }
}))

const feedback = await import('@/utils/feedback')

function installApi(overrides: Record<string, unknown> = {}): Record<string, any> {
  const aria2 = {
    getStatus: vi.fn(async () => ({ isRunning: true, pid: 1, retryCount: 0, config: null })),
    start: vi.fn(async () => ({ success: true })),
    stop: vi.fn(async () => ({ success: true })),
    restart: vi.fn(async () => ({ success: true })),
    updateConfig: vi.fn(async () => ({ success: true })),
    ...overrides
  }
  vi.stubGlobal('window', { electronAPI: { aria2 } })
  return aria2
}

async function load(): Promise<typeof import('./useAria2LocalService')> {
  vi.resetModules()
  return await import('./useAria2LocalService')
}

beforeEach(() => { vi.clearAllMocks(); vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('useAria2LocalService coverage2：初始化与轮询', () => {
  it('初始化成功后建立 5 秒轮询，stopStatusCheck 清除', async () => {
    const aria2 = installApi()
    const mod = await load()
    mod.initLocalService()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(5000)
    expect(aria2.getStatus).toHaveBeenCalledTimes(2)
    mod.stopStatusCheck()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fetchStatus 抛非 Error 时字符串化写入错误', async () => {
    installApi({ getStatus: vi.fn(async () => { throw 'status-raw' }) })
    const mod = await load()
    mod.initLocalService()
    await vi.runAllTicks()
    expect(mod.useAria2LocalService().processInfo.value.error).toBe('status-raw')
    mod.stopStatusCheck()
  })
})

describe('useAria2LocalService coverage2：操作锁与错误分支', () => {
  it('stop 进行中再次 stop 提示 stoppingWait', async () => {
    let resolveStop: (v: unknown) => void = () => {}
    installApi({ stop: vi.fn(() => new Promise(resolve => { resolveStop = resolve })) })
    const mod = await load()
    const service = mod.useAria2LocalService()
    const first = service.stop()
    const second = await service.stop()
    expect(second).toBe(false)
    expect(feedback.message.warning).toHaveBeenCalledWith('localService.stoppingWait')
    resolveStop({ success: true })
    await first
  })

  it('restart 失败走专用动作名与失败文案', async () => {
    installApi({ restart: vi.fn(async () => { throw new Error('restart-down') }) })
    const mod = await load()
    const service = mod.useAria2LocalService()
    await expect(service.restart()).resolves.toBe(false)
    expect(feedback.message.error).toHaveBeenCalledWith('localService.restartFailed|{"error":"restart-down"}')
  })

  it('start 抛非 Error 时字符串化', async () => {
    installApi({ start: vi.fn(async () => { throw 'start-raw' }) })
    const mod = await load()
    const service = mod.useAria2LocalService()
    await expect(service.start()).resolves.toBe(false)
    expect(feedback.message.error).toHaveBeenCalledWith('localService.startFailed|{"error":"start-raw"}')
  })

  it('updateConfig 抛非 Error 时字符串化', async () => {
    installApi({ updateConfig: vi.fn(async () => { throw 'update-raw' }) })
    const mod = await load()
    const service = mod.useAria2LocalService()
    await expect(service.updateConfig({ port: 1 })).resolves.toBe(false)
    expect(feedback.message.error).toHaveBeenCalledWith('localService.updateConfigFailed|{"error":"update-raw"}')
  })
})

describe('useAria2LocalService coverage2：配置错误码映射', () => {
  it('config_write_failed 无 error 时用空串', async () => {
    installApi({ updateConfig: vi.fn(async () => ({ success: false, code: 'config_write_failed' })) })
    const mod = await load()
    await expect(mod.useAria2LocalService().updateConfig({ port: 1 })).resolves.toBe(false)
    expect(feedback.message.error).toHaveBeenCalledWith('localService.writeConfigFailed|{"error":""}')
  })

  it('未知错误码无 error 时用空串', async () => {
    installApi({ updateConfig: vi.fn(async () => ({ success: false, code: 'weird' })) })
    const mod = await load()
    await expect(mod.useAria2LocalService().updateConfig({ port: 1 })).resolves.toBe(false)
    expect(feedback.message.error).toHaveBeenCalledWith('localService.updateConfigFailed|{"error":""}')
  })
})
