import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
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

function installApi(overrides: Record<string, unknown> = {}): Record<string, any> {
  const api: Record<string, any> = {
    streamDownloadCancel: vi.fn(async () => true),
    streamDownloadDiscard: vi.fn(async () => true),
    streamDownloadDeleteFile: vi.fn(async () => ({ success: true })),
    onStreamDownloadEvent: vi.fn(() => () => {}),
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
  stubLocalStorage()
  streamTaskPersistence.clear()
})

afterEach(() => {
  streamTaskPersistence.clear()
  vi.unstubAllGlobals()
})

describe('coverage3: streamTaskStore removeTask failures', () => {
  it('discard returning false reports cancel failure and keeps the task', async () => {
    installApi({ streamDownloadDiscard: vi.fn(async () => false) })
    const store = useStreamTaskStore()
    makeTask(store, 'g1', { status: 'paused' })
    const result = await store.removeTask('g1')
    expect(result).toEqual({ success: false, error: 'Cancel failed' })
    expect(store.tasks.map(t => t.gid)).toContain('g1')
  })

  it('fallback cancel returning false also reports cancel failure', async () => {
    installApi({ streamDownloadDiscard: undefined, streamDownloadCancel: vi.fn(async () => false) })
    const store = useStreamTaskStore()
    makeTask(store, 'g2', { status: 'active' })
    const result = await store.removeTask('g2')
    expect(result).toEqual({ success: false, error: 'Cancel failed' })
  })
})
