import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ devLog: vi.fn() }))
vi.mock('@/utils/devLog', () => ({ devLog: (...args: unknown[]) => h.devLog(...args) }))

const STORAGE_KEY = 'taskSizeSnapshots'
const storage = new Map<string, string>()
const setItem = vi.fn((key: string, value: string) => { storage.set(key, value) })

function installStorage(customSetItem?: (key: string, value: string) => void): void {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: customSetItem ?? setItem,
    removeItem: (key: string) => { storage.delete(key) }
  })
}

type Service = typeof import('./taskSizeSnapshotService')['taskSizeSnapshotService']

async function loadService(): Promise<Service> {
  vi.resetModules()
  const module = await import('./taskSizeSnapshotService')
  return module.taskSizeSnapshotService
}

function task(gid: string, status: string, totalLength: string, completedLength: string) {
  return { gid, status, totalLength, completedLength }
}

beforeEach(() => {
  storage.clear()
  setItem.mockClear()
  h.devLog.mockClear()
  installStorage()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('taskSizeSnapshotService 补测：刷新与落盘失败', () => {
  it('从存储恢复的快照在本运行首次见到且大小未变时，只刷新 updatedAt 并落盘', async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ g1: { totalLength: 100, completedLength: 40, updatedAt: 1000 } }))
    const service = await loadService()
    expect(service.size).toBe(1)

    const tasks = [task('g1', 'active', '100', '40')]
    const result = service.hydrate(tasks)

    // totalLength > 0 走 record，changed 保持 false：数组引用不变
    expect(result).toBe(tasks)
    // 大小相同但本轮首次见到 -> record 返回 true -> scheduleSave -> flush 落盘
    service.flush()
    expect(setItem).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(storage.get(STORAGE_KEY) as string) as Record<string, { updatedAt: number }>
    expect(saved.g1.updatedAt).toBeGreaterThan(1000)
  })

  it('localStorage.setItem 抛错时 saveToStorage 记 devLog 且不向上抛出', async () => {
    const service = await loadService()
    service.hydrate([task('g2', 'active', '200', '20')])
    // 覆盖落盘调用：设置写入即抛错的 localStorage
    installStorage(() => { throw new Error('quota exceeded') })
    expect(() => service.flush()).not.toThrow()
    expect(h.devLog).toHaveBeenCalledWith('Task size snapshot save failed:', expect.any(Error))
  })
})

describe('taskSizeSnapshotService 补测：损坏的持久化数据被忽略', () => {
  it('顶层不是对象（数组）时整段忽略', async () => {
    storage.set(STORAGE_KEY, JSON.stringify([{ totalLength: 100 }]))
    const service = await loadService()
    expect(service.size).toBe(0)
  })

  it('快照值不是对象时逐条跳过', async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ a: 5, b: 'x', c: null }))
    const service = await loadService()
    expect(service.size).toBe(0)
  })

  it('totalLength 缺失、非数字或非正数时跳过该条', async () => {
    storage.set(STORAGE_KEY, JSON.stringify({ a: { totalLength: 0 }, b: { totalLength: -1 }, c: {}, d: { totalLength: '100' } }))
    const service = await loadService()
    expect(service.size).toBe(0)
  })
})
