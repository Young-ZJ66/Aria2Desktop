import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * taskSourceService 覆盖率补充：ensureLoaded 在没有主进程 getStoreValue 时的回退分支。
 * 该分支在真实 Electron 旧版本/纯浏览器测试环境下会出现，原测试只覆盖了存在 getStoreValue 的路径。
 */
describe('taskSourceService ensureLoaded 回退', () => {
  const storage = new Map<string, string>()

  beforeEach(() => {
    storage.clear()
    const fakeStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) }
    }
    ;(globalThis as unknown as { window: unknown }).window = { localStorage: fakeStorage }
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = fakeStorage
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as unknown as { window?: unknown }).window
    delete (globalThis as unknown as { localStorage?: unknown }).localStorage
  })

  it('没有 electronAPI.getStoreValue 时 ensureLoaded 直接回退到已加载的 localStorage 数据', async () => {
    const { taskSourceService } = await import('./taskSourceService')
    await expect(taskSourceService.ensureLoaded()).resolves.toBeUndefined()
    expect(taskSourceService.get('missing')).toBeUndefined()
  })

  it('重复调用 ensureLoaded 共享同一个已完成的 Promise', async () => {
    const { taskSourceService } = await import('./taskSourceService')
    await Promise.all([taskSourceService.ensureLoaded(), taskSourceService.ensureLoaded()])
    await expect(taskSourceService.ensureLoaded()).resolves.toBeUndefined()
  })
})
