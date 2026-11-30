/**
 * 任务列表行内操作的统一实现。
 *
 * 为什么抽出来：暂停/继续/重试分 aria2 任务与流媒体（yt-dlp）任务两套，六个函数
 * 之前各写一遍"防重入锁 + try/catch/finally + 成功/失败提示 + 失败回刷"，只有
 * store 方法与 i18n key 不同。改一句提示文案或加一次回刷要改六处，漏一处就是
 * 两套任务行为不一致，而这种不一致在界面上极难发现。
 *
 * 这里把骨架收敛成一个 runGuarded：调用方只描述"做什么"和"成功/失败怎么说"。
 */
import type { Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { message } from '@/utils/feedback'
import { getUserFriendlyError } from '@/utils/errorMessages'
import { useTaskStore } from '@/stores/taskStore'
import { useStreamTaskStore } from '@/stores/streamTaskStore'

/**
 * 一次操作的结果。
 *
 * 失败分两种：抛异常（RPC 断开等）与返回业务失败（流媒体 store 用布尔/结果对象
 * 表达"这次没做成"）。两者都要走同一套提示，所以业务失败也收敛成 outcome。
 */
type RowOperationOutcome = { ok: true } | { ok: false, error: unknown }

interface RowOperationOptions {
  /** 成功提示的 i18n key；省略则不提示（例如队列移动只关心失败） */
  successKey?: string
  /** 失败提示的 i18n key，模板中的 {error} 会填入翻译后的错误 */
  failKey: string
  /** 无具体错误信息时用于 {error} 的 i18n key（流媒体操作的业务失败没有原因） */
  fallbackKey?: string
  /** 成功后是否重载任务列表（涉及 aria2 队列位置的操作用得到） */
  reloadOnSuccess?: boolean
  /** 失败后是否重载任务列表（失败常意味着本地状态与 aria2 实际状态不符） */
  reloadOnError?: boolean
  /** 日志前缀，便于按操作定位问题 */
  logLabel: string
}

export function useTaskRowOperations(operatingTasks: Ref<Set<string>>) {
  const taskStore = useTaskStore()
  const streamTaskStore = useStreamTaskStore()
  const { t } = useI18n()

  /**
   * 所有单任务操作的统一骨架：防重入 → 执行 → 提示 → 必要时回刷 → 解锁。
   *
   * 防重入用调用方传入的 operatingTasks：模板里的按钮 disabled 依赖同一个集合，
   * 两处共用才能保证"按钮变灰"与"真的不会重复提交"是同一件事。
   */
  async function runGuarded(
    gid: string,
    action: () => Promise<RowOperationOutcome>,
    options: RowOperationOptions
  ): Promise<void> {
    if (operatingTasks.value.has(gid)) return
    operatingTasks.value.add(gid)
    try {
      const outcome = await action()
      if (!outcome.ok) {
        message.error(t(options.failKey, { error: describeFailure(outcome.error, options) }))
        if (options.reloadOnError) await taskStore.loadAllTasks()
        return
      }
      if (options.successKey) message.success(t(options.successKey))
      if (options.reloadOnSuccess) await taskStore.loadAllTasks()
    } catch (error: unknown) {
      console.error(`${options.logLabel}:`, error)
      message.error(t(options.failKey, { error: describeFailure(error, options) }))
      if (options.reloadOnError) await taskStore.loadAllTasks()
    } finally {
      operatingTasks.value.delete(gid)
    }
  }

  /** 把任意错误翻译成给用户看的一句话；无原因时用调用方给的兜底 key */
  function describeFailure(error: unknown, options: RowOperationOptions): string {
    const fallback = options.fallbackKey ? t(options.fallbackKey) : undefined
    return getUserFriendlyError(error, fallback)
  }

  /** 队列上移/下移/置顶：仅失败时提示并回刷（队列位置以 aria2 为准） */
  function moveTaskInQueue(gid: string, direction: 'up' | 'down' | 'top'): Promise<void> {
    return runGuarded(gid, async () => {
      await taskStore.moveInQueue(gid, direction)
      return { ok: true }
    }, {
      failKey: 'task.queueMoveFailed',
      reloadOnError: true,
      logLabel: '调整队列位置失败'
    })
  }

  function pauseTask(gid: string): Promise<void> {
    return runGuarded(gid, async () => {
      await taskStore.pauseTask(gid, true)
      return { ok: true }
    }, {
      successKey: 'task.taskPaused',
      failKey: 'task.pauseFailed',
      reloadOnError: true,
      logLabel: '暂停任务失败'
    })
  }

  function unpauseTask(gid: string): Promise<void> {
    return runGuarded(gid, async () => {
      await taskStore.unpauseTask(gid)
      return { ok: true }
    }, {
      successKey: 'task.taskStarted',
      failKey: 'task.startFailed',
      reloadOnError: true,
      logLabel: '开始任务失败'
    })
  }

  function retryTask(gid: string): Promise<void> {
    return runGuarded(gid, async () => {
      await taskStore.retryErrorTask(gid)
      return { ok: true }
    }, {
      successKey: 'task.taskRetried',
      failKey: 'task.retryFailed',
      reloadOnSuccess: true,
      reloadOnError: true,
      logLabel: '重试任务失败'
    })
  }

  /**
   * 流媒体任务的 store 方法直接返回成/败而不是抛错，因此这里把"false"翻译成 outcome。
   * 它们不经过 aria2，不需要回刷列表（store 自己维护）。
   */
  function pauseStreamTask(gid: string): Promise<void> {
    return runGuarded(gid, async () => {
      const paused = await streamTaskStore.pauseTask(gid)
      return paused ? { ok: true } : { ok: false, error: undefined }
    }, {
      successKey: 'task.taskPaused',
      failKey: 'task.pauseFailed',
      fallbackKey: 'common.unknown',
      logLabel: '暂停流媒体下载失败'
    })
  }

  function resumeStreamTask(gid: string): Promise<void> {
    return runGuarded(gid, async () => {
      const resumed = await streamTaskStore.resumeTask(gid)
      return resumed ? { ok: true } : { ok: false, error: undefined }
    }, {
      successKey: 'task.taskStarted',
      failKey: 'task.startFailed',
      fallbackKey: 'common.unknown',
      logLabel: '继续流媒体下载失败'
    })
  }

  function retryStreamTask(gid: string): Promise<void> {
    return runGuarded(gid, async () => {
      const result = await streamTaskStore.retryTask(gid)
      return result.success ? { ok: true } : { ok: false, error: result.error }
    }, {
      successKey: 'task.taskRetried',
      failKey: 'task.retryFailed',
      logLabel: '重试流媒体下载失败'
    })
  }

  return {
    moveTaskInQueue,
    pauseTask,
    unpauseTask,
    retryTask,
    pauseStreamTask,
    resumeStreamTask,
    retryStreamTask
  }
}
