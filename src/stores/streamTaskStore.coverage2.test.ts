import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { StreamDownloadEvent } from '@/types/electron'
import { STREAM_TASK_STORAGE_KEY, streamTaskPersistence } from '@/services/streamTaskPersistenceService'
import { useStreamTaskStore } from './streamTaskStore'

function stubLocalStorage(initial?: string): void {
  let value: string | null = initial ?? null
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === STREAM_TASK_STORAGE_KEY ? value : null),
    setItem: (key: string, next: string) => { if (key === STREAM_TASK_STORAGE_KEY) value = next },
    removeItem: (key: string) => { if (key === STREAM_TASK_STORAGE_KEY) value = null }
  })
}

let emit: ((event: StreamDownloadEvent) => void) | null = null

function installApi(overrides: Record<string, unknown> = {}): Record<string, any> {
  const api: Record<string, any> = {
    streamDownloadStart: vi.fn(async () => ({ success: true, id: 'sd-new' })),
    streamDownloadCancel: vi.fn(async () => true),
    streamDownloadDiscard: vi.fn(async () => true),
    streamDownloadPause: vi.fn(async () => true),
    streamDownloadResume: vi.fn(async () => true),
    streamDownloadDeleteFile: vi.fn(async () => ({ success: true })),
    onStreamDownloadEvent: vi.fn((callback: (event: StreamDownloadEvent) => void) => {
      emit = callback
      return () => { emit = null }
    }),
    ...overrides
  }
  for (const [key, value] of Object.entries(api)) if (value === undefined) delete api[key]
  vi.stubGlobal('window', { electronAPI: api })
  return api
}

function makeTask(store: ReturnType<typeof useStreamTaskStore>, gid: string, patch: Record<string, unknown> = {}): void {
  store.tasks.push({
    gid,
    url: 'https://example.com/video',
    formatId: '30080',
    merge: true,
    outputDir: 'D:/Downloads',
    title: '测试视频',
    status: 'active',
    percent: 10,
    speedBytes: 1024,
    speedText: '1.00 KiB/s',
    eta: '00:10',
    totalBytes: 1_000_000,
    downloadedBytes: 100_000,
    createdAt: 1_700_000_000_000,
    ...patch
  } as never)
}

beforeEach(() => {
  setActivePinia(createPinia())
  emit = null
  stubLocalStorage()
  streamTaskPersistence.clear()
  installApi()
})

afterEach(() => {
  streamTaskPersistence.clear()
  vi.unstubAllGlobals()
})

describe('streamTaskStore coverage2：输入快照与降级', () => {
  it('startTask 标题为空时用 url，subtitle 缺省 includeAuto 不写入', async () => {
    const store = useStreamTaskStore()
    await store.startTask({ url: 'https://example.com/a', formatId: '1', merge: true, outputDir: 'D:/D', title: '', subtitle: { enabled: true, languages: ['zh'] } })
    expect(store.tasks[0].title).toBe('https://example.com/a')
    expect(store.tasks[0].input?.subtitle).toEqual({ enabled: true, languages: ['zh'] })
  })

  it('subtitle 显式 includeAuto=false 会保留该字段', async () => {
    const store = useStreamTaskStore()
    await store.startTask({ url: 'https://example.com/a', formatId: '1', merge: true, outputDir: 'D:/D', title: 't', subtitle: { enabled: true, languages: ['en'], includeAuto: false } })
    expect(store.tasks[0].input?.subtitle).toEqual({ enabled: true, languages: ['en'], includeAuto: false })
  })

  it('started 事件重复到达只保留一条；title 缺失回退 url', async () => {
    const store = useStreamTaskStore()
    emit!({ type: 'started', id: 'sd-x', url: 'https://example.com/fallback', formatId: '1', merge: true, outputDir: 'D:/D', title: undefined } as never)
    emit!({ type: 'started', id: 'sd-x', url: 'https://example.com/other', formatId: '1', merge: true, outputDir: 'D:/D', title: '第二次' } as never)
    expect(store.tasks).toHaveLength(1)
    expect(store.tasks[0].title).toBe('https://example.com/fallback')
  })

  it('retryTask 在顶层字段缺失时回退到保存的 input，且不保留旧任务', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-old', {
      url: '',
      formatId: '',
      outputDir: '',
      title: '',
      status: 'error',
      input: {
        url: 'https://saved.example/a',
        formatId: 'saved-fmt',
        merge: true,
        outputDir: 'D:/saved',
        title: 'saved-title',
        subtitle: { enabled: true, languages: ['en'] }
      }
    })
    const api = installApi({ streamDownloadStart: vi.fn(async () => ({ success: true, id: 'sd-retry' })) })
    await expect(store.retryTask('sd-old')).resolves.toEqual({ success: true, id: 'sd-retry' })
    expect(api.streamDownloadStart).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://saved.example/a', formatId: 'saved-fmt', outputDir: 'D:/saved', title: 'saved-title' }))
    expect(store.findByGid('sd-old')).toBeUndefined()
    expect(store.findByGid('sd-retry')).toBeDefined()
  })

  it('retryTask 完全无 input 时使用空串兜底', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-bare', { url: '', formatId: '', outputDir: '', title: '', status: 'error' })
    const api = installApi({ streamDownloadStart: vi.fn(async () => ({ success: true, id: 'sd-retry2' })) })
    await store.retryTask('sd-bare')
    expect(api.streamDownloadStart).toHaveBeenCalledWith(expect.objectContaining({ url: '', formatId: '', title: '', outputDir: '' }))
  })
})

describe('streamTaskStore coverage2：事件与删除边界', () => {
  it('activeSpeedBytes 对缺失 speedBytes 的进行中任务按 0 计', () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'active', speedBytes: undefined })
    makeTask(store, 'sd-2', { status: 'paused', speedBytes: 50 })
    expect(store.activeSpeedBytes).toBe(0)
  })

  it('进度条目标题只有 entryIndex 无 entryCount 时不加序号', () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1')
    emit!({ type: 'progress', id: 'sd-1', percent: 50, entryTitle: '单集', entryIndex: 2 } as never)
    expect(store.tasks[0].title).toBe('单集')
  })

  it('完成事件 filePath 以分隔符结尾时标题回退完整路径', () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { title: '', url: 'https://example.com/video' })
    emit!({ type: 'completed', id: 'sd-1', filePath: 'D:/Downloads/' } as StreamDownloadEvent)
    expect(store.tasks[0].title).toBe('D:/Downloads/')
  })

  it('进行中任务 discard 成功后移除记录', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1')
    installApi({ streamDownloadDiscard: vi.fn(async () => true) })
    await expect(store.removeTask('sd-1')).resolves.toEqual({ success: true })
    expect(store.findByGid('sd-1')).toBeUndefined()
  })

  it('完成态删除文件返回失败且无 error 时使用默认文案', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'complete', filePath: 'D:/Downloads/a.mp4', filePaths: ['D:/Downloads/a.mp4'] })
    installApi({ streamDownloadDeleteFile: vi.fn(async () => ({ success: false })) })
    await expect(store.removeTask('sd-1', true)).resolves.toEqual({ success: false, error: 'File deletion failed' })
  })

  it('恢复持久化任务时以当前列表 gid 去重', () => {
    stubLocalStorage(JSON.stringify({ schemaVersion: 1, tasks: [{ gid: 'sd-old', url: 'https://e.com/a', status: 'complete', createdAt: 1 }] }))
    const store = useStreamTaskStore()
    expect(store.findByGid('sd-old')).toBeDefined()
  })

  it('完成态删除文件时无路径则跳过删除', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'complete' })
    const api = installApi()
    await expect(store.removeTask('sd-1', true)).resolves.toEqual({ success: true })
    expect(api.streamDownloadDeleteFile).not.toHaveBeenCalled()
  })

  it('完成态删除文件成功时删除记录', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'complete', filePath: 'D:/Downloads/a.mp4', filePaths: ['D:/Downloads/a.mp4'] })
    const api = installApi()
    await expect(store.removeTask('sd-1', true)).resolves.toEqual({ success: true })
    expect(api.streamDownloadDeleteFile).toHaveBeenCalledTimes(1)
    expect(store.findByGid('sd-1')).toBeUndefined()
  })

  it('删除文件抛非 Error 时字符串化并保留任务', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'complete', filePath: 'D:/Downloads/a.mp4', filePaths: ['D:/Downloads/a.mp4'] })
    installApi({ streamDownloadDeleteFile: vi.fn(async () => { throw 'raw-failure' }) })
    await expect(store.removeTask('sd-1', true)).resolves.toEqual({ success: false, error: 'raw-failure' })
  })

  it('非完成态清理目录抛非 Error 时字符串化', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'error' })
    installApi({ streamDownloadDiscard: vi.fn(async () => { throw 'cleanup-raw' }) })
    await expect(store.removeTask('sd-1', true)).resolves.toEqual({ success: false, error: 'cleanup-raw' })
  })

  it('非完成态清理目录返回 false 时保留记录', async () => {
    const store = useStreamTaskStore()
    makeTask(store, 'sd-1', { status: 'error' })
    installApi({ streamDownloadDiscard: vi.fn(async () => false) })
    await expect(store.removeTask('sd-1', true)).resolves.toEqual({ success: false, error: 'File deletion failed' })
    expect(store.findByGid('sd-1')).toBeDefined()
  })
})
