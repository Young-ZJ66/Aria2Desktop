import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Aria2Task } from '@/types/aria2'
import type { QueueSettings } from '@/shared/appSettings'
import { createAutoRetryQueue, type AutoRetryQueueDeps } from './useAutoRetryQueue'

function makeTask(gid: string, status: Aria2Task['status']): Aria2Task {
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
    files: []
  } as unknown as Aria2Task
}

/** 空集合：表示“上一轮没有任何任务” */
const EMPTY: ReadonlySet<string> = new Set()

function setup(overrides: Partial<AutoRetryQueueDeps> = {}) {
  const settings: { queue: QueueSettings | undefined } = {
    queue: { retryEnabled: true, retryMaxAttempts: 3, retryDelaySeconds: 30 }
  }
  const retryTask = vi.fn(async (gid: string) => `new-${gid}`)
  const recordRetryMarker = vi.fn()
  const queue = createAutoRetryQueue({
    getQueueSettings: () => settings.queue,
    retryTask,
    recordRetryMarker,
    ...overrides
  })
  return { queue, settings, retryTask, recordRetryMarker }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('createAutoRetryQueue.schedule', () => {
  it('刚掉进 stopped 的 error 任务按 retryDelaySeconds 到点重试并打标记', async () => {
    const { queue, retryTask, recordRetryMarker } = setup()
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)

    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(retryTask).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(retryTask).toHaveBeenCalledWith('g1')
    expect(recordRetryMarker).toHaveBeenCalledWith('g1 #1')
  })

  it('启动时加载到的历史失败任务不排期', async () => {
    const { queue, retryTask } = setup()
    queue.schedule([makeTask('g1', 'error')], new Set(['g1']), EMPTY, EMPTY)

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(retryTask).not.toHaveBeenCalled()
  })

  it('排期只认上一轮在 active 或 waiting 的任务', async () => {
    const { queue } = setup()
    queue.schedule([makeTask('g1', 'error')], EMPTY, EMPTY, new Set(['g1']))
    expect(vi.getTimerCount()).toBe(1)
  })

  it('非 error 状态不排期', () => {
    const { queue } = setup()
    queue.schedule([makeTask('g1', 'paused')], EMPTY, new Set(['g1']), EMPTY)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('autoRetry 关闭时不排期', async () => {
    const { queue, settings, retryTask } = setup()
    settings.queue = { retryEnabled: false }
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(retryTask).not.toHaveBeenCalled()
  })

  it('定时器等待期间关掉开关，到点也不重试', async () => {
    const { queue, settings, retryTask, recordRetryMarker } = setup()
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    settings.queue = { retryEnabled: false }

    await vi.advanceTimersByTimeAsync(30_000)
    expect(retryTask).not.toHaveBeenCalled()
    expect(recordRetryMarker).not.toHaveBeenCalled()
  })

  it('重试次数按新 gid 继承，达到上限后不再排期', async () => {
    const { queue, settings, retryTask } = setup()
    settings.queue = { retryEnabled: true, retryMaxAttempts: 1, retryDelaySeconds: 30 }
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(retryTask).toHaveBeenCalledTimes(1)

    // 重试后拿到 new-g1，再次失败时次数已用完
    queue.schedule([makeTask('new-g1', 'error')], EMPTY, new Set(['new-g1']), EMPTY)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(retryTask).toHaveBeenCalledTimes(1)
  })

  it('同一任务重复 schedule 不会叠加定时器', async () => {
    const { queue, retryTask } = setup()
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)

    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(retryTask).toHaveBeenCalledTimes(1)
  })
})

describe('createAutoRetryQueue 的取消与清理', () => {
  it('cancel 取消尚未触发的重试', async () => {
    const { queue, retryTask } = setup()
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    queue.cancel('g1')

    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(retryTask).not.toHaveBeenCalled()
  })

  it('clear 清空定时器与已排期记录，之后可以重新排期', async () => {
    const { queue, retryTask } = setup()
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    queue.clear()

    expect(vi.getTimerCount()).toBe(0)
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(retryTask).toHaveBeenCalledTimes(1)
  })

  it('重试抛错只 warn，并清理排期以便下次还能重试', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const retryTask = vi.fn(async (): Promise<string> => {
      throw new Error('boom')
    })
    const { queue } = setup({ retryTask })
    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(warn).toHaveBeenCalledWith('Auto retry failed:', 'g1', expect.any(Error))
    expect(vi.getTimerCount()).toBe(0)

    queue.schedule([makeTask('g1', 'error')], EMPTY, new Set(['g1']), EMPTY)
    expect(vi.getTimerCount()).toBe(1)
  })
})
