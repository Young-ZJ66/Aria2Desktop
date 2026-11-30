import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const h = vi.hoisted(() => ({
  t: vi.fn((key: string, params?: { error?: string }) => (params?.error ? `${key}:${params.error}` : key)),
  success: vi.fn(),
  error: vi.fn(),
  friendly: vi.fn((_error: unknown, fallback?: string) => fallback ?? 'friendly-error'),
  taskStore: {
    moveInQueue: vi.fn(async (_gid: string, _direction: string) => undefined),
    pauseTask: vi.fn(async (_gid: string, _manual: boolean) => undefined),
    unpauseTask: vi.fn(async (_gid: string) => undefined),
    retryErrorTask: vi.fn(async (_gid: string) => undefined),
    loadAllTasks: vi.fn(async () => undefined)
  },
  streamTaskStore: {
    pauseTask: vi.fn(async (_gid: string) => true),
    resumeTask: vi.fn(async (_gid: string) => true),
    retryTask: vi.fn(async (_gid: string) => ({ success: true, error: undefined as string | undefined }))
  }
}))

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: h.t }) }))
vi.mock('@/utils/feedback', () => ({ message: { success: h.success, error: h.error } }))
vi.mock('@/utils/errorMessages', () => ({ getUserFriendlyError: h.friendly }))
vi.mock('@/stores/taskStore', () => ({ useTaskStore: () => h.taskStore }))
vi.mock('@/stores/streamTaskStore', () => ({ useStreamTaskStore: () => h.streamTaskStore }))

import { useTaskRowOperations } from './useTaskRowOperations'

function setup() {
  const operatingTasks = ref(new Set<string>())
  const ops = useTaskRowOperations(operatingTasks)
  return { operatingTasks, ops }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.taskStore.moveInQueue.mockResolvedValue(undefined)
  h.taskStore.pauseTask.mockResolvedValue(undefined)
  h.taskStore.unpauseTask.mockResolvedValue(undefined)
  h.taskStore.retryErrorTask.mockResolvedValue(undefined)
  h.taskStore.loadAllTasks.mockResolvedValue(undefined)
  h.streamTaskStore.pauseTask.mockResolvedValue(true)
  h.streamTaskStore.resumeTask.mockResolvedValue(true)
  h.streamTaskStore.retryTask.mockResolvedValue({ success: true, error: undefined })
  h.friendly.mockImplementation((_error: unknown, fallback?: string) => fallback ?? 'friendly-error')
})

describe('useTaskRowOperations 统一骨架', () => {
  it('暂停任务成功：调用 store、提示成功并释放锁', async () => {
    const { ops, operatingTasks } = setup()
    await ops.pauseTask('g1')
    expect(h.taskStore.pauseTask).toHaveBeenCalledWith('g1', true)
    expect(h.success).toHaveBeenCalledWith('task.taskPaused')
    expect(operatingTasks.value.has('g1')).toBe(false)
  })

  it('开始任务成功：unpauseTask 只传 gid', async () => {
    const { ops } = setup()
    await ops.unpauseTask('g2')
    expect(h.taskStore.unpauseTask).toHaveBeenCalledWith('g2')
    expect(h.success).toHaveBeenCalledWith('task.taskStarted')
  })

  it('重试任务成功：成功后回刷列表', async () => {
    const { ops } = setup()
    await ops.retryTask('g3')
    expect(h.taskStore.retryErrorTask).toHaveBeenCalledWith('g3')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
    expect(h.success).toHaveBeenCalledWith('task.taskRetried')
  })

  it('队列移动成功：不提示成功但传对方向，失败才回刷', async () => {
    const { ops } = setup()
    await ops.moveTaskInQueue('g4', 'top')
    expect(h.taskStore.moveInQueue).toHaveBeenCalledWith('g4', 'top')
    expect(h.success).not.toHaveBeenCalled()
  })

  it('队列移动失败：记录日志、提示失败并回刷', async () => {
    const { ops, operatingTasks } = setup()
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.taskStore.moveInQueue.mockRejectedValueOnce(new Error('rpc down'))
    await ops.moveTaskInQueue('g5', 'down')
    expect(logSpy).toHaveBeenCalledWith('调整队列位置失败:', expect.any(Error))
    logSpy.mockRestore()
    expect(h.error).toHaveBeenCalledWith('task.queueMoveFailed:friendly-error')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
    expect(operatingTasks.value.has('g5')).toBe(false)
  })

  it('流媒体暂停返回 false：走业务失败提示并使用 fallback key', async () => {
    const { ops } = setup()
    h.streamTaskStore.pauseTask.mockResolvedValueOnce(false)
    await ops.pauseStreamTask('s1')
    expect(h.friendly).toHaveBeenCalledWith(undefined, 'common.unknown')
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed:common.unknown')
    expect(h.success).not.toHaveBeenCalled()
    expect(h.taskStore.loadAllTasks).not.toHaveBeenCalled()
  })

  it('流媒体暂停成功：提示成功且不回刷任务列表', async () => {
    const { ops } = setup()
    await ops.pauseStreamTask('s6')
    expect(h.success).toHaveBeenCalledWith('task.taskPaused')
    expect(h.taskStore.loadAllTasks).not.toHaveBeenCalled()
  })

  it('流媒体暂停抛异常：无 reloadOnError 时不回刷', async () => {
    const { ops } = setup()
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.streamTaskStore.pauseTask.mockRejectedValueOnce(new Error('pipe broken'))
    await ops.pauseStreamTask('s7')
    logSpy.mockRestore()
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed:common.unknown')
    expect(h.taskStore.loadAllTasks).not.toHaveBeenCalled()
  })

  it('流媒体继续成功 / 返回 false 两条路径', async () => {
    const { ops } = setup()
    await ops.resumeStreamTask('s2')
    expect(h.success).toHaveBeenCalledWith('task.taskStarted')
    h.streamTaskStore.resumeTask.mockResolvedValueOnce(false)
    await ops.resumeStreamTask('s3')
    expect(h.error).toHaveBeenCalledWith('task.startFailed:common.unknown')
  })

  it('流媒体重试成功与业务失败（带具体 error）', async () => {
    const { ops } = setup()
    await ops.retryStreamTask('s4')
    expect(h.success).toHaveBeenCalledWith('task.taskRetried')
    h.streamTaskStore.retryTask.mockResolvedValueOnce({ success: false, error: 'yt-dlp missing' })
    await ops.retryStreamTask('s5')
    expect(h.friendly).toHaveBeenCalledWith('yt-dlp missing', undefined)
    expect(h.error).toHaveBeenCalledWith('task.retryFailed:friendly-error')
  })

  it('操作抛异常：捕获、提示、按 reloadOnError 回刷并释放锁', async () => {
    const { ops, operatingTasks } = setup()
    const logSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.taskStore.pauseTask.mockRejectedValueOnce(new Error('boom'))
    await ops.pauseTask('g6')
    expect(logSpy).toHaveBeenCalledWith('暂停任务失败:', expect.any(Error))
    logSpy.mockRestore()
    expect(h.error).toHaveBeenCalledWith('task.pauseFailed:friendly-error')
    expect(h.taskStore.loadAllTasks).toHaveBeenCalledTimes(1)
    expect(operatingTasks.value.has('g6')).toBe(false)
  })

  it('同一 gid 正在操作时第二次调用直接返回，不再执行 action', async () => {
    const { ops, operatingTasks } = setup()
    let release!: () => void
    h.taskStore.pauseTask.mockImplementationOnce(() => new Promise<undefined>((resolve) => { release = () => resolve(undefined) }))
    const first = ops.pauseTask('g7')
    const second = ops.pauseTask('g7')
    expect(h.taskStore.pauseTask).toHaveBeenCalledTimes(1)
    expect(operatingTasks.value.has('g7')).toBe(true)
    release()
    await Promise.all([first, second])
    expect(operatingTasks.value.has('g7')).toBe(false)
  })

  it('不同 gid 可并行，互不阻塞', async () => {
    const { ops } = setup()
    await Promise.all([ops.pauseTask('a'), ops.unpauseTask('b')])
    expect(h.taskStore.pauseTask).toHaveBeenCalledWith('a', true)
    expect(h.taskStore.unpauseTask).toHaveBeenCalledWith('b')
  })
})
