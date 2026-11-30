import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Aria2Task } from '@/types/aria2'

type Handler = (payload?: unknown) => void

const h = vi.hoisted(() => {
  const state = {
    conn: null as null | { service: unknown },
    settings: {
      queue: { retryEnabled: false, retryMaxAttempts: 3, retryDelaySeconds: 0 }
    } as Record<string, unknown>,
    lists: { active: [] as unknown[], waiting: [] as unknown[], stopped: [] as unknown[] },
    persistedGids: new Set<string>(),
    persistedTasks: new Map<string, unknown>(),
    removedPersisted: [] as string[],
    removedTimes: [] as string[],
    recordedAdds: [] as Array<{ gid: string; name: string }>,
    sources: new Map<string, unknown>(),
    sourceRecords: [] as Array<{ gid: string; source: unknown; options?: unknown }>,
    removedSources: [] as string[],
    saveMarked: [] as string[],
    retryMarkers: [] as string[],
    deleteCalls: [] as unknown[][],
    taskFilePaths: [] as string[],
    filePathsThrow: false,
    ensureGate: null as null | (() => void),
    ensureThrows: false,
    deleteResult: { success: true, results: [] as Array<{ success: boolean; error?: string }> } as {
      success: boolean
      results: Array<{ success: boolean; error?: string }>
      error?: string
    },
    removalOutcome: { ok: true } as { ok: boolean; error?: unknown },
    notifyThrows: false,
    completeTimes: new Map<string, number>()
  }
  return { state }
})

vi.mock('./connectionStore', async () => {
  const { shallowReactive } = await import('vue')
  const store = shallowReactive({ service: null as unknown })
  h.state.conn = store as unknown as { service: unknown }
  return { useConnectionStore: () => store }
})

vi.mock('./settingsStore', () => ({
  useSettingsStore: () => ({ settings: h.state.settings })
}))

vi.mock('@/services/completedTaskDeleteService', () => ({
  completedTaskDeleteService: {
    deleteCompletedTask: (...args: unknown[]) => {
      h.state.deleteCalls.push(args)
      return Promise.resolve(h.state.deleteResult)
    },
    getTaskFilePaths: () => {
      if (h.state.filePathsThrow) throw new Error('no file info')
      return h.state.taskFilePaths
    }
  }
}))

vi.mock('@/services/taskPersistenceService', () => ({
  taskPersistenceService: {
    ensureLoaded: () => {
      if (h.state.ensureGate !== null) {
        return new Promise<void>((resolve) => {
          h.state.ensureGate = () => {
            h.state.ensureGate = null
            resolve()
          }
        })
      }
      if (h.state.ensureThrows) return Promise.reject(new Error('persist load failed'))
      return Promise.resolve()
    },
    isTaskPersisted: (gid: string) => h.state.persistedGids.has(gid),
    getPersistedTask: (gid: string) => h.state.persistedTasks.get(gid) ?? null,
    removePersistedTask: (gid: string) => {
      h.state.removedPersisted.push(gid)
    },
    persistCompletedTask: () => {},
    mergeWithAria2Tasks: (tasks: unknown[]) => tasks
  }
}))

vi.mock('@/services/taskTimeService', () => ({
  taskTimeService: {
    recordTaskAdd: (gid: string, name: string) => {
      h.state.recordedAdds.push({ gid, name })
    },
    recordTaskComplete: () => {},
    getCompleteTime: (gid: string) => h.state.completeTimes.get(gid),
    removeTaskTime: (gid: string) => {
      h.state.removedTimes.push(gid)
    }
  }
}))

vi.mock('@/services/sessionManager', () => ({
  sessionManager: {
    markTaskForSave: (gid: string) => {
      h.state.saveMarked.push(gid)
    }
  }
}))

vi.mock('@/services/taskSourceService', () => ({
  taskSourceService: {
    ensureLoaded: () => Promise.resolve(),
    record: (gid: string, source: unknown, options?: unknown) => {
      h.state.sources.set(gid, { source, options })
      h.state.sourceRecords.push({ gid, source, options })
    },
    get: (gid: string) => h.state.sources.get(gid),
    remove: (gid: string) => {
      h.state.sources.delete(gid)
      h.state.removedSources.push(gid)
    }
  }
}))

vi.mock('@/services/taskRemovalCore', () => ({
  removeFromEngine: () => Promise.resolve(h.state.removalOutcome)
}))

vi.mock('@/composables/useTrafficMonitor', () => ({
  useTrafficMonitor: () => ({
    recordRetryMarker: (label: string) => {
      h.state.retryMarkers.push(label)
    },
    speedHistory: { value: [] },
    retryMarkers: { value: [] },
    startMonitor: () => {},
    stopMonitor: () => {},
    resetHistory: () => {}
  })
}))

import { useTaskStore } from './taskStore'

function makeTask(gid: string, status: Aria2Task['status'], extra: Record<string, unknown> = {}): Aria2Task {
  return {
    gid,
    status,
    totalLength: '100',
    completedLength: '10',
    uploadLength: '0',
    downloadSpeed: '0',
    uploadSpeed: '0',
    connections: '0',
    numSeeders: '0',
    dir: 'D:/Downloads',
    files: [],
    ...extra
  } as unknown as Aria2Task
}

function makeService(overrides: Record<string, unknown> = {}) {
  const handlers = new Map<string, Set<Handler>>()
  // 测试桩要能被逐个方法替换，统一用 any 方便按需覆盖
  const service: Record<string, any> = {
    multicall: vi.fn(async () => [
      [[...h.state.lists.active]],
      [[...h.state.lists.waiting]],
      [[...h.state.lists.stopped]]
    ]),
    tellActive: vi.fn(async () => [...h.state.lists.active]),
    tellWaiting: vi.fn(async () => [...h.state.lists.waiting]),
    tellStopped: vi.fn(async () => [...h.state.lists.stopped]),
    addUri: vi.fn(async () => 'added-gid'),
    addTorrent: vi.fn(async () => 'torrent-gid'),
    addMetalink: vi.fn(async () => ['ml-1']),
    remove: vi.fn(async () => 'OK'),
    forceRemove: vi.fn(async () => 'OK'),
    removeDownloadResult: vi.fn(async () => 'OK'),
    pause: vi.fn(async () => 'OK'),
    forcePause: vi.fn(async () => 'OK'),
    unpause: vi.fn(async () => 'OK'),
    pauseAll: vi.fn(async () => 'OK'),
    unpauseAll: vi.fn(async () => 'OK'),
    saveSession: vi.fn(async () => 'OK'),
    tellStatus: vi.fn(async () => makeTask('g1', 'error')),
    getOption: vi.fn(async () => ({ dir: 'D:/Downloads' })),
    changePosition: vi.fn(async () => 3),
    on: vi.fn((event: string, fn: Handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set())
      handlers.get(event)!.add(fn)
    }),
    off: vi.fn((event: string, fn: Handler) => {
      handlers.get(event)?.delete(fn)
    }),
    emit: (event: string, payload?: unknown) => {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(payload)
    },
    handlerCount: (event: string) => handlers.get(event)?.size ?? 0,
    ...overrides
  }
  return service
}

function resetState(): void {
  if (h.state.conn) h.state.conn.service = null
  h.state.settings = { queue: { retryEnabled: false, retryMaxAttempts: 3, retryDelaySeconds: 0 } }
  h.state.lists = { active: [], waiting: [], stopped: [] }
  h.state.persistedGids.clear()
  h.state.persistedTasks.clear()
  h.state.removedPersisted.length = 0
  h.state.removedTimes.length = 0
  h.state.recordedAdds.length = 0
  h.state.sources.clear()
  h.state.sourceRecords.length = 0
  h.state.removedSources.length = 0
  h.state.saveMarked.length = 0
  h.state.retryMarkers.length = 0
  h.state.deleteCalls.length = 0
  h.state.taskFilePaths = []
  h.state.filePathsThrow = false
  h.state.ensureGate = null
  h.state.ensureThrows = false
  h.state.deleteResult = { success: true, results: [] }
  h.state.removalOutcome = { ok: true }
  h.state.notifyThrows = false
  h.state.completeTimes.clear()
}

function stubWindow(api: Record<string, unknown> | null): void {
  vi.stubGlobal('window', api === null ? {} : { electronAPI: api })
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetState()
  stubWindow(null)
  // 这些用例刻意制造失败分支，产品代码会打 warn/error；静音掉避免刷屏
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('taskStore coverage2：剩余边界分支', () => {
  it('第二次全量刷新把历史完成任务估算为 24 小时前，不重复记录', async () => {
    h.state.lists.stopped = [makeTask('s-old', 'complete')]
    h.state.conn!.service = makeService()
    const store = useTaskStore()
    await store.loadAllTasks()
    await store.loadAllTasks()
    expect(store.completedTasks.map(task => task.gid)).toEqual(['s-old'])
  })

  it('已有完成时间时直接复用记录时间，不再走 24 小时估算', async () => {
    h.state.completeTimes.set('s-known', 123456)
    h.state.lists.stopped = [makeTask('s-known', 'complete')]
    h.state.conn!.service = makeService()
    const store = useTaskStore()
    await store.loadAllTasks()
    expect(store.completedTasks.map(task => task.gid)).toEqual(['s-known'])
  })

  it('addUriBatch 空 URI 的 fallbackName 回退为 Unknown', async () => {
    const service = makeService()
    h.state.conn!.service = service
    const store = useTaskStore()
    const result = await store.addUriBatch([{ requestId: 'r-empty', uri: '' }])
    expect(result.added).toHaveLength(1)
    expect(h.state.recordedAdds[h.state.recordedAdds.length - 1]?.name).toBe('Unknown')
  })

  it('addUriBatch 全部失败且错误为非 Error 时逐行字符串化，不触发保存', async () => {
    const service = makeService()
    service.addUri.mockRejectedValue('raw-failure')
    h.state.conn!.service = service
    const store = useTaskStore()
    const result = await store.addUriBatch([{ requestId: 'r1', uri: 'https://a/1.zip' }])
    expect(result.added).toHaveLength(0)
    expect(result.failed[0]?.error).toBe('raw-failure')
    expect(service.saveSession).not.toHaveBeenCalled()
  })

  it('addUri 的 URI 只含斜杠与空串时分别回退到路径片段和 Unknown', async () => {
    const service = makeService()
    service.addUri.mockResolvedValueOnce('g-slash').mockResolvedValueOnce('g-empty')
    h.state.conn!.service = service
    const store = useTaskStore()
    await store.addUri(['/'])
    await store.addUri([''])
    expect(h.state.recordedAdds.map(item => item.name)).toEqual(['/', 'Unknown'])
  })

  it('removeTaskFiles 在 deleteResult 无 results 且无 error 时用 unknown 组装错误', async () => {
    const service = makeService()
    h.state.conn!.service = service
    h.state.lists.active = [makeTask('a-del', 'active')]
    h.state.taskFilePaths = ['D:/Downloads/a.bin']
    h.state.deleteResult = { success: false } as unknown as typeof h.state.deleteResult
    stubWindow({ deleteFiles: async () => h.state.deleteResult })
    const store = useTaskStore()
    await store.loadAllTasks()
    await expect(store.removeTask('a-del', true)).rejects.toThrow('文件删除失败: unknown')
  })

  it('removeTaskFiles 在 deleteResult.error 存在时透传该错误', async () => {
    const service = makeService()
    h.state.conn!.service = service
    h.state.lists.active = [makeTask('a-del2', 'active')]
    h.state.taskFilePaths = ['D:/Downloads/b.bin']
    h.state.deleteResult = { success: false, error: 'disk', results: [] } as typeof h.state.deleteResult
    stubWindow({ deleteFiles: async () => h.state.deleteResult })
    const store = useTaskStore()
    await store.loadAllTasks()
    await expect(store.removeTask('a-del2', true)).rejects.toThrow('文件删除失败: disk')
  })

  it('removeTaskRecord 错误为非 Error 时字符串化原因', async () => {
    const service = makeService()
    h.state.conn!.service = service
    h.state.lists.active = [makeTask('a-rec', 'active')]
    h.state.removalOutcome = { ok: false, error: 'raw-remove' }
    const store = useTaskStore()
    await store.loadAllTasks()
    await expect(store.removeTask('a-rec', false)).rejects.toThrow('删除任务记录失败: raw-remove')
  })

  it('forceRemove 抛非 Error 且任务仍在时字符串化停止失败原因', async () => {
    const service = makeService()
    service.forceRemove.mockRejectedValue('raw-stop')
    h.state.conn!.service = service
    h.state.lists.active = [makeTask('a-stop', 'active')]
    const store = useTaskStore()
    await store.loadAllTasks()
    await expect(store.removeTask('a-stop', false)).rejects.toThrow('停止任务失败: raw-stop')
  })

  it('retryErrorTask 来源 kind 非 uri 且 files.uris 缺失时回退为空并报 No URIs', async () => {
    const service = makeService()
    service.tellStatus.mockResolvedValueOnce(makeTask('g-retry', 'error', { files: [{ path: 'x.bin' }] }))
    h.state.conn!.service = service
    h.state.sources.set('g-retry', { source: { kind: 'other' } })
    const store = useTaskStore()
    await expect(store.retryErrorTask('g-retry')).rejects.toThrow('No URIs found')
  })

  it('retryErrorTask 无来源记录且无 files 时也走空回退', async () => {
    const service = makeService()
    service.tellStatus.mockResolvedValueOnce(makeTask('g-nosrc', 'error'))
    h.state.conn!.service = service
    const store = useTaskStore()
    await expect(store.retryErrorTask('g-nosrc')).rejects.toThrow('No URIs found')
  })
})
