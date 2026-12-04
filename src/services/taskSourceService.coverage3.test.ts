import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * taskSourceService 补测：ensureLoaded 把后端记录与本地独有记录合并后，
 * 并集超过 MAX_RECORDS(2000) 时 trimToLimit 按 createdAt 淘汰最旧记录。
 */
const MAX = 2000
const backendData: Record<string, unknown> = {}
for (let i = 0; i < MAX; i += 1) {
  backendData['backend-' + i] = { source: { kind: 'uri', uris: ['https://example.com/' + i] }, createdAt: 1000 + i }
}

const localData = {
  'local-1': { source: { kind: 'uri', uris: ['https://example.com/local'] }, createdAt: 1 }
}

describe('taskSourceService 补测：并集超限淘汰', () => {
  const storage = new Map<string, string>()
  let getStoreValue: ReturnType<typeof vi.fn>

  beforeEach(() => {
    storage.clear()
    storage.set('taskSources', JSON.stringify(localData))
    getStoreValue = vi.fn(async () => backendData)
    const fakeStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) }
    }
    ;(globalThis as unknown as { window: unknown }).window = {
      localStorage: fakeStorage,
      electronAPI: { getStoreValue, setStoreValue: vi.fn(async () => undefined) }
    }
    ;(globalThis as unknown as { localStorage: unknown }).localStorage = fakeStorage
    vi.resetModules()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as unknown as { window?: unknown }).window
    delete (globalThis as unknown as { localStorage?: unknown }).localStorage
  })

  it('2000 条后端记录 + 1 条本地独有记录时淘汰 createdAt 最旧的记录', async () => {
    const { taskSourceService } = await import('./taskSourceService')
    await taskSourceService.ensureLoaded()

    expect(getStoreValue).toHaveBeenCalledWith('taskSources')
    // 本地独有记录 createdAt 最小，被 trimToLimit 淘汰
    expect(taskSourceService.get('local-1')).toBeUndefined()
    // 后端记录保留（含最早的一条：它的 createdAt 比本地记录大）
    expect(taskSourceService.get('backend-0')).toBeDefined()
    expect(taskSourceService.get('backend-1999')).toBeDefined()
  })
})
