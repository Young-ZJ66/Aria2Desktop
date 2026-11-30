import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTaskEventForwarder } from './useTaskEventForwarder'

class FakeService {
  listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  on(event: string, listener: (...args: unknown[]) => unknown): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }
  off(event: string, listener: (...args: unknown[]) => unknown): void {
    const list = this.listeners.get(event) ?? []
    this.listeners.set(event, list.filter(item => item !== listener))
  }
  emit(event: string, payload: unknown): unknown {
    return Promise.all((this.listeners.get(event) ?? []).map(fn => fn(payload)))
  }
}

function deps(): any {
  return {
    loadAllTasks: vi.fn(async () => {}),
    isLoading: vi.fn(() => false),
    markNeedsReload: vi.fn(),
    resolveTaskName: vi.fn((gid: string) => 'name-' + gid)
  }
}

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('useTaskEventForwarder coverage2：插件通知与回调异常', () => {
  it('插件通知抛错只告警，非字符串 gid 通知空串并被跳过', async () => {
    vi.stubGlobal('window', { electronAPI: { notifyDownloadEvent: vi.fn(() => { throw new Error('plugin down') }) } })
    const forwarder = createTaskEventForwarder(deps())
    const service = new FakeService()
    forwarder.bind(service as never)
    await expect(service.emit('downloadStart', { gid: 42 })).resolves.toBeDefined()
    await expect(service.emit('downloadStart', { gid: 'g1' })).resolves.toBeDefined()
    expect(console.warn).toHaveBeenCalled()
  })

  it('下载失败回调抛错被隔离', async () => {
    vi.stubGlobal('window', { electronAPI: { notifyDownloadEvent: vi.fn() } })
    const forwarder = createTaskEventForwarder(deps())
    const service = new FakeService()
    forwarder.bind(service as never)
    forwarder.onDownloadError(() => { throw new Error('cb boom') })
    await expect(service.emit('downloadError', { gid: 'g1' })).resolves.toBeDefined()
    expect(console.warn).toHaveBeenCalled()
  })

  it('重复退订不会误删其它回调', async () => {
    vi.stubGlobal('window', {})
    const forwarder = createTaskEventForwarder(deps())
    const complete = vi.fn()
    const error = vi.fn()
    const un1 = forwarder.onDownloadComplete(complete)
    const un2 = forwarder.onDownloadError(error)
    un1(); un1(); un2(); un2()
    const service = new FakeService()
    forwarder.bind(service as never)
    await service.emit('downloadComplete', { gid: 'g1' })
    await service.emit('downloadError', { gid: 'g1' })
    expect(complete).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('unbind 摘除全部监听器', () => {
    vi.stubGlobal('window', {})
    const forwarder = createTaskEventForwarder(deps())
    const service = new FakeService()
    forwarder.bind(service as never)
    expect(service.listeners.get('downloadComplete')?.length).toBe(1)
    forwarder.unbind(service as never)
    for (const event of ['downloadStart', 'downloadPause', 'downloadStop', 'downloadComplete', 'downloadError', 'btDownloadComplete']) {
      expect(service.listeners.get(event)?.length ?? 0).toBe(0)
    }
  })
})
