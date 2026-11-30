import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, type Ref } from 'vue'

const h = vi.hoisted(() => ({
  t: vi.fn((key: string, params?: { error?: string }) =>
    params && 'error' in params ? `${key}#${String(params.error)}` : key),
  friendly: vi.fn((error: unknown, fallback?: string) => {
    if (fallback !== undefined) return `fallback:${fallback}`
    return error instanceof Error ? `friendly:${error.message}` : 'friendly:unknown'
  }),
  success: vi.fn(),
  error: vi.fn(),
  taskStore: {
    pauseTask: vi.fn(),
    unpauseTask: vi.fn(),
    retryErrorTask: vi.fn(),
    moveInQueue: vi.fn(),
    loadAllTasks: vi.fn()
  },
  streamStore: {
    pauseTask: vi.fn(),
    resumeTask: vi.fn(),
    retryTask: vi.fn()
  }
}))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: h.t }) }))
vi.mock('@/utils/feedback', () => ({ message: { success: h.success, error: h.error } }))
vi.mock('@/utils/errorMessages', () => ({ getUserFriendlyError: h.friendly }))
vi.mock('@/stores/taskStore', () => ({ useTaskStore: () => h.taskStore }))
vi.mock('@/stores/streamTaskStore', () => ({ useStreamTaskStore: () => h.streamStore }))

const { useTaskRowOperations } = await import('./useTaskRowOperations')

type Ops = ReturnType<typeof useTaskRowOperations>

function setup(): { ops: Ops; operatingTasks: Ref<Set<string>> } {
  const operatingTasks = ref(new Set<string>())
  const ops = useTaskRowOperations(operatingTasks)
  return { ops, operatingTasks }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.taskStore.pauseTask.mockResolvedValue(undefined)
  h.taskStore.unpauseTask.mockResolvedValue(undefined)
  h.taskStore.retryErrorTask.mockResolvedValue(undefined)
  h.taskStore.moveInQueue.mockResolvedValue(0)
  h.taskStore.loadAllTasks.mockResolvedValue(undefined)
  h.streamStore.pauseTask.mockResolvedValue(true)
  h.streamStore.resumeTask.mockResolvedValue(true)
  h.streamStore.retryTask.mockResolvedValue({ success: true })
})

describe('useTaskRowOperations 导出与防重入', () => {
  it('返回全部七个行内操作', () => {
    const { ops } = setup()
    expect(Object.keys(ops).sort()).toEqual([
      'moveTaskInQueue', 'pauseStreamTask', 'pauseTask', 'resumeStreamTask',
      'retryStreamTask', 'retryTask', 'unpauseTask'
    ].sort())
  })

  it('gid 已在锁集合中时直接返回，不调用 store，也不释放已有的锁', async () => {
    const { ops, operatingTasks } = setup()
    operatingTasks.value.add('g-locked')
    await ops.pauseTask('g-locked')
    expect(h.taskStore.pauseTask).not.toHaveBeenCalled()
    expect(h.success).not.toHaveBeenCalled()
    expect(operatingTasks.value.has('g-locked')).toBe(true)
  })

  it('同一 gid 第一次未完成时第二次调用直接返回（防重入）', async () => {
    const { ops, operatingTasks } = setup()
    const gate = deferred<void>()
    h.taskStore.pauseTask.mockReturnValueOnce(gate.promise)
    const first = ops.pauseTask('g1')
    expect(operatingTasks.value.has('g1')).toBe(true)
    const second = ops.pauseTask('g1')
    await second
    expect(h.taskStore.pauseTask).toHaveBeenCalledTimes(1)
    gate.resolve()
    await first
    expect(operatingTasks.value.has('g1')).toBe(false)
  })
})

describe('runGuarded 成功路径', () => {
  it('pauseTask 调用 store.pauseTask(gid, true) 并提示成功、释放锁', async () => {
    const { ops, operatingTasks } = setup()
    await ops.pauseTask('g1')
    expect(h.taskStore.pauseTask).toHaveBeenCalledWith('g1', true)
    expect(h.success).toHaveBeenCalledWith('task.taskPaused')
    expect(h.error).not.toHaveBeenCalled()
    expect(operatingTasks.value.size).toBe(0)
  })

  it('unpauseTask 调用 store.unpauseTask 并提示 taskStarted', async () => {
    const { ops } = setup()
    await ops.unpauseTask('g2')
    expect(h.taskStore.unpauseTask).toHaveBeenCalledWith('g2')
    expect(h.success).toHaveBeenCalledWith('task.taskStarted')
  })

  it('retryTask 成功后重新加载任务列表（reloadOnSuccess）', async () => {
    const { ops } = setup()
    await ops.retryTask('g3')
    expect(h.taskStore.retryErrorTask).toHaveBeenCalledWith('g3')
    expect(h.success).toHaveBeenCalledWith('task.taskRetried')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
  })

  it.each(['up', 'down', 'top'] as const)('moveTaskInQueue 传递方向 %s 且成功不提示', async (direction) => {
    const { ops } = setup()
    await ops.moveTaskInQueue('g4', direction)
    expect(h.taskStore.moveInQueue).toHaveBeenCalledWith('g4', direction)
    expect(h.success).not.toHaveBeenCalled()
    expect(h.error).not.toHaveBeenCalled()
  })

  it('pauseStreamTask 返回 true 时提示成功', async () => {
    const { ops } = setup()
    await ops.pauseStreamTask('s1')
    expect(h.streamStore.pauseTask).toHaveBeenCalledWith('s1')
    expect(h.success).toHaveBeenCalledWith('task.taskPaused')
  })

  it('resumeStreamTask 返回 true 时提示成功', async () => {
    const { ops } = setup()
    await ops.resumeStreamTask('s2')
    expect(h.streamStore.resumeTask).toHaveBeenCalledWith('s2')
    expect(h.success).toHaveBeenCalledWith('task.taskStarted')
  })

  it('retryStreamTask 返回 {success:true} 时提示成功', async () => {
    const { ops } = setup()
    await ops.retryStreamTask('s3')
    expect(h.streamStore.retryTask).toHaveBeenCalledWith('s3')
    expect(h.success).toHaveBeenCalledWith('task.taskRetried')
  })
})

describe('runGuarded 业务失败路径', () => {
  it('pauseStreamTask 返回 false 时用 fallbackKey 兜底并提示失败，不重载列表', async () => {
    const { ops, operatingTasks } = setup()
    h.streamStore.pauseTask.mockResolvedValueOnce(false)
    await ops.pauseStreamTask('s1')
    expect(h.friendly).toHaveBeenCalledWith(undefined, 'common.unknown')
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed#fallback:common.unknown')
    expect(h.success).not.toHaveBeenCalled()
    expect(h.taskStore.loadAllTasks).not.toHaveBeenCalled()
    expect(operatingTasks.value.size).toBe(0)
  })

  it('resumeStreamTask 返回 false 时用 fallbackKey 兜底', async () => {
    const { ops } = setup()
    h.streamStore.resumeTask.mockResolvedValueOnce(false)
    await ops.resumeStreamTask('s2')
    expect(h.error).toHaveBeenCalledWith('task.startFailed#fallback:common.unknown')
  })

  it('retryStreamTask 返回 {success:false,error} 时把错误交给错误翻译器', async () => {
    const { ops } = setup()
    const boom = new Error('retry rejected')
    h.streamStore.retryTask.mockResolvedValueOnce({ success: false, error: boom })
    await ops.retryStreamTask('s3')
    expect(h.friendly).toHaveBeenCalledWith(boom, undefined)
    expect(h.error).toHaveBeenCalledWith('task.retryFailed#friendly:retry rejected')
  })

  it('moveTaskInQueue 业务失败视为异常（store 抛错）时提示并回刷', async () => {
    const { ops } = setup()
    h.taskStore.moveInQueue.mockRejectedValueOnce(new Error('queue down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ops.moveTaskInQueue('g5', 'down')
    expect(spy).toHaveBeenCalledWith('调整队列位置失败:', expect.any(Error))
    expect(h.error).toHaveBeenCalledWith('task.queueMoveFailed#friendly:queue down')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })
})

describe('runGuarded 异常路径与回刷', () => {
  it('pauseTask 抛异常时记录日志、提示失败、reloadOnError 回刷并释放锁', async () => {
    const { ops, operatingTasks } = setup()
    const boom = new Error('rpc disconnected')
    h.taskStore.pauseTask.mockRejectedValueOnce(boom)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ops.pauseTask('g6')
    expect(spy).toHaveBeenCalledWith('暂停任务失败:', boom)
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed#friendly:rpc disconnected')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
    expect(operatingTasks.value.has('g6')).toBe(false)
    spy.mockRestore()
  })

  it('retryTask 失败时同时走 reloadOnError（成功才走 reloadOnSuccess，此处只回刷一次）', async () => {
    const { ops } = setup()
    h.taskStore.retryErrorTask.mockRejectedValueOnce(new Error('retry failed'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ops.retryTask('g7')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
    expect(h.success).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('没有 reloadOnError 的流媒体操作异常时不回刷', async () => {
    const { ops } = setup()
    h.streamStore.pauseTask.mockRejectedValueOnce(new Error('stream down'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ops.pauseStreamTask('s4')
    expect(h.taskStore.loadAllTasks).not.toHaveBeenCalled()
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed#fallback:common.unknown')
    spy.mockRestore()
  })

  it('异常发生在 action 之前同步抛出时也释放锁', async () => {
    const { ops, operatingTasks } = setup()
    h.taskStore.moveInQueue.mockImplementationOnce(() => {
      throw new Error('sync boom')
    })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ops.moveTaskInQueue('g8', 'top')
    expect(operatingTasks.value.has('g8')).toBe(false)
    expect(h.error).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('t 收到带 error 参数的对象（翻译模板插值）', async () => {
    const { ops } = setup()
    h.taskStore.pauseTask.mockRejectedValueOnce(new Error('x'))
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await ops.pauseTask('g9')
    expect(h.t).toHaveBeenCalledWith('task.pauseFailed', { error: 'friendly:x' })
    spy.mockRestore()
  })

  it('业务失败且 options 通过原型继承到 reloadOnError 时回刷列表（防御分支）', async () => {
    const { ops } = setup()
    h.streamStore.pauseTask.mockResolvedValueOnce(false)
    ;(Object.prototype as unknown as Record<string, unknown>).reloadOnError = true
    try {
      await ops.pauseStreamTask('s-proto')
    } finally {
      delete (Object.prototype as unknown as Record<string, unknown>).reloadOnError
    }
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed#fallback:common.unknown')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
  })
})
