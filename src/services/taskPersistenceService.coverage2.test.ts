import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  const map = new Map<string, string>()
  ;(globalThis as any).localStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) }
  }
  ;(globalThis as any).window = {}
})

import { taskPersistenceService } from './taskPersistenceService'

const service = taskPersistenceService as any

function stubLocalStorage(setItem?: (key: string, value: string) => void): void {
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: setItem ?? (() => {}),
    removeItem: () => {}
  })
}

function fakeTask(gid: string): any {
  return { gid, status: 'complete', files: [] }
}

beforeEach(() => {
  vi.useFakeTimers()
  service.persistedTasks = new Map()
  service.MAX_TASKS = 50_000
  service.lastPersistError = null
  if (service.persistTimer) { clearTimeout(service.persistTimer); service.persistTimer = null }
  stubLocalStorage()
  vi.stubGlobal('window', {})
})

afterEach(() => {
  if (service.persistTimer) { clearTimeout(service.persistTimer); service.persistTimer = null }
  service.persistedTasks = new Map()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('taskPersistenceService coverage2：全量落盘失败信息', () => {
  it('后端失败且无 error 时使用默认文案', async () => {
    vi.stubGlobal('window', { electronAPI: { savePersistedTasks: vi.fn(async () => ({ success: false })) } })
    await expect(service.flush()).resolves.toBe(false)
    expect(service.getLastPersistError()).toBe('保存失败')
  })

  it('后端抛非 Error 时字符串化', async () => {
    vi.stubGlobal('window', { electronAPI: { savePersistedTasks: vi.fn(async () => { throw 'backend-raw' }) } })
    await expect(service.flush()).resolves.toBe(false)
    expect(service.getLastPersistError()).toBe('backend-raw')
  })

  it('localStorage 抛非 Error 时字符串化', async () => {
    stubLocalStorage(() => { throw 'quota-raw' })
    vi.stubGlobal('window', {})
    await expect(service.flush()).resolves.toBe(false)
    expect(service.getLastPersistError()).toBe('quota-raw')
  })
})

describe('taskPersistenceService coverage2：增量写入失败回退', () => {
  it('增量保存失败无 error 时用默认文案并安排合批', async () => {
    const save = vi.fn(async () => ({ success: false }))
    vi.stubGlobal('window', { electronAPI: { savePersistedTask: save } })
    await service.persistCompletedTask(fakeTask('g1'))
    expect(service.getLastPersistError()).toBe('保存失败')
    expect(service.persistTimer).toBeTruthy()
  })

  it('增量保存抛非 Error 时字符串化并安排合批', async () => {
    vi.stubGlobal('window', { electronAPI: { savePersistedTask: vi.fn(async () => { throw 'save-raw' }) } })
    await service.persistCompletedTask(fakeTask('g1'))
    expect(service.getLastPersistError()).toBe('save-raw')
    expect(service.persistTimer).toBeTruthy()
  })
})

describe('taskPersistenceService coverage2：增量删除失败', () => {
  it('删除失败无 error 时默认文案（非 fallback）', async () => {
    vi.stubGlobal('window', { electronAPI: { deletePersistedTasks: vi.fn(async () => ({ success: false })) } })
    await service.deleteIncremental(['g1'])
    expect(service.getLastPersistError()).toBe('删除失败')
  })

  it('删除抛非 Error 时字符串化并安排合批', async () => {
    vi.stubGlobal('window', { electronAPI: { deletePersistedTasks: vi.fn(async () => { throw 'delete-raw' }) } })
    await service.deleteIncremental(['g1'])
    expect(service.getLastPersistError()).toBe('delete-raw')
    expect(service.persistTimer).toBeTruthy()
  })
})

describe('taskPersistenceService coverage2：清理排序与过期', () => {
  it('cleanupOldTasks 按 completedAt/persistedAt 排序并裁剪；空裁剪分支也安全', () => {
    service.MAX_TASKS = 2
    service.persistedTasks = new Map([
      ['a', { gid: 'a', persistedAt: 10, completedAt: undefined }],
      ['b', { gid: 'b', persistedAt: 20, completedAt: 5 }],
      ['c', { gid: 'c', persistedAt: 30, completedAt: 40 }]
    ])
    service.cleanupOldTasks()
    expect(Array.from(service.persistedTasks.keys())).toEqual(['a', 'c'])
    service.MAX_TASKS = 10
    service.cleanupOldTasks()
    expect(service.persistedTasks.size).toBe(2)
  })

  it('cleanupExpiredTasks 同时处理 completedAt 缺失与存在的情况', () => {
    const old = Date.now() - 3 * 24 * 60 * 60 * 1000
    service.persistedTasks = new Map([
      ['a', { gid: 'a', persistedAt: old }],
      ['b', { gid: 'b', persistedAt: old, completedAt: old }],
      ['c', { gid: 'c', persistedAt: Date.now(), completedAt: Date.now() }]
    ])
    service.cleanupExpiredTasks(1)
    expect(Array.from(service.persistedTasks.keys())).toEqual(['c'])
    expect(service.persistTimer).toBeTruthy()
  })
})

describe('taskPersistenceService coverage2：清空失败', () => {
  it('清空后端返回失败且无 error 时使用默认文案', async () => {
    vi.stubGlobal('window', { electronAPI: { clearPersistedTasks: vi.fn(async () => ({ success: false })) } })
    await expect(service.clearAllPersistedTasks()).resolves.toBe(false)
    expect(service.getLastPersistError()).toBe('清空失败')
  })

  it('清空后端抛非 Error 时字符串化并回退全量保存', async () => {
    vi.stubGlobal('window', { electronAPI: {
      clearPersistedTasks: vi.fn(async () => { throw 'clear-raw' }),
      savePersistedTasks: vi.fn(async () => ({ success: true }))
    } })
    await expect(service.clearAllPersistedTasks()).resolves.toBe(true)
    expect(service.getLastPersistError()).toBeNull()
  })
})
