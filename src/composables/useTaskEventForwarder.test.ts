import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Aria2Service } from '@/services/aria2Service'
import { createTaskEventForwarder, type TaskEventForwarderDeps } from './useTaskEventForwarder'

type Handler = (...args: unknown[]) => void

function makeService() {
  const handlers = new Map<string, Set<Handler>>()
  return {
    on: vi.fn((event: string, handler: Handler) => {
      const set = handlers.get(event) ?? new Set<Handler>()
      set.add(handler)
      handlers.set(event, set)
    }),
    off: vi.fn((event: string, handler: Handler) => {
      handlers.get(event)?.delete(handler)
    }),
    /** 断言接线数量：应该每个事件只有一个监听器 */
    handlerCount(event: string): number {
      return handlers.get(event)?.size ?? 0
    },
    /** 依次触发某个事件的所有监听器，并等异步处理器跑完 */
    async emit(event: string, payload?: unknown): Promise<void> {
      const set = handlers.get(event)
      if (!set) return
      await Promise.all([...set].map(handler => handler(payload)))
    }
  }
}

const DOWNLOAD_EVENTS = ['downloadStart', 'downloadPause', 'downloadStop', 'downloadComplete', 'downloadError']

let notifyDownloadEvent: ReturnType<typeof vi.fn>

function setup(overrides: Partial<TaskEventForwarderDeps> = {}) {
  const order: string[] = []
  const names = new Map<string, string>([['g1', '文件.zip']])
  const loadAllTasks = vi.fn(async () => {
    order.push('load')
  })
  const markNeedsReload = vi.fn()
  const forwarder = createTaskEventForwarder({
    loadAllTasks,
    isLoading: () => false,
    markNeedsReload,
    resolveTaskName: gid => names.get(gid) ?? '',
    ...overrides
  })
  return { forwarder, loadAllTasks, markNeedsReload, order }
}

beforeEach(() => {
  notifyDownloadEvent = vi.fn()
  vi.stubGlobal('window', { electronAPI: { notifyDownloadEvent } })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('createTaskEventForwarder.bind', () => {
  it('每个下载事件只挂一个监听器，complete/start/error 换成专属处理', () => {
    const { forwarder } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)

    for (const event of DOWNLOAD_EVENTS) {
      expect(service.handlerCount(event)).toBe(1)
    }
    // BT 做种完成也要接线，否则 BT 下载完成既不通知也不计入统计
    expect(service.handlerCount('btDownloadComplete')).toBe(1)
  })

  it('isLoading 为真时只标记补刷，不再发起刷新', async () => {
    const { forwarder, loadAllTasks, markNeedsReload } = setup({ isLoading: () => true })
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)

    await service.emit('downloadPause', { gid: 'g1' })
    expect(markNeedsReload).toHaveBeenCalledTimes(1)
    expect(loadAllTasks).not.toHaveBeenCalled()
  })

  it('downloadStart 触发刷新并转发插件事件', async () => {
    const { forwarder, loadAllTasks } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)

    await service.emit('downloadStart', { gid: 'g1' })
    expect(loadAllTasks).toHaveBeenCalledTimes(1)
    expect(notifyDownloadEvent).toHaveBeenCalledWith('downloadStart', 'g1', '文件.zip')
  })

  it('downloadComplete 先刷新列表，再回调，最后通知插件', async () => {
    const { forwarder, order } = setup()
    notifyDownloadEvent.mockImplementation(() => {
      order.push('notify')
    })
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)
    const callback = vi.fn(() => {
      order.push('callback')
    })
    forwarder.onDownloadComplete(callback)

    await service.emit('downloadComplete', { gid: 'g1' })
    expect(callback).toHaveBeenCalledWith('g1')
    expect(notifyDownloadEvent).toHaveBeenCalledWith('downloadComplete', 'g1', '文件.zip')
    expect(order).toEqual(['load', 'callback', 'notify'])
  })

  it('downloadError 刷新后调用错误回调并通知插件', async () => {
    const { forwarder, loadAllTasks } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)
    const callback = vi.fn()
    forwarder.onDownloadError(callback)

    await service.emit('downloadError', { gid: 'g1' })
    expect(loadAllTasks).toHaveBeenCalledTimes(1)
    expect(callback).toHaveBeenCalledWith('g1')
    expect(notifyDownloadEvent).toHaveBeenCalledWith('downloadError', 'g1', '文件.zip')
  })

  it('btDownloadComplete 复用下载完成逻辑', async () => {
    const { forwarder } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)
    const callback = vi.fn()
    forwarder.onDownloadComplete(callback)

    await service.emit('btDownloadComplete', { gid: 'g1' })
    expect(callback).toHaveBeenCalledWith('g1')
    expect(notifyDownloadEvent).toHaveBeenCalledWith('downloadComplete', 'g1', '文件.zip')
  })

  it('空 gid 不转发插件事件', async () => {
    const { forwarder } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)

    await service.emit('downloadComplete', undefined)
    expect(notifyDownloadEvent).not.toHaveBeenCalled()
  })

  it('回调抛错不影响后续回调与插件通知', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { forwarder } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)
    const bad = vi.fn(() => {
      throw new Error('boom')
    })
    const good = vi.fn()
    forwarder.onDownloadComplete(bad)
    forwarder.onDownloadComplete(good)

    await service.emit('downloadComplete', { gid: 'g1' })
    expect(warn).toHaveBeenCalled()
    expect(good).toHaveBeenCalledWith('g1')
    expect(notifyDownloadEvent).toHaveBeenCalledWith('downloadComplete', 'g1', '文件.zip')
  })
})

describe('createTaskEventForwarder 的订阅与解绑', () => {
  it('取消订阅后不再收到回调', async () => {
    const { forwarder } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)
    const callback = vi.fn()
    const off = forwarder.onDownloadComplete(callback)
    off()

    await service.emit('downloadComplete', { gid: 'g1' })
    expect(callback).not.toHaveBeenCalled()
  })

  it('unbind 后所有监听器都被摘掉', () => {
    const { forwarder } = setup()
    const service = makeService()
    forwarder.bind(service as unknown as Aria2Service)
    forwarder.unbind(service as unknown as Aria2Service)

    for (const event of [...DOWNLOAD_EVENTS, 'btDownloadComplete']) {
      expect(service.handlerCount(event)).toBe(0)
    }
  })
})
