import type { Aria2Task } from '@/types/aria2'
import type { QueueSettings } from '@/shared/appSettings'

export interface AutoRetryQueueDeps {
  /** 每次调用都重新读取设置：定时器触发时用户可能已经把开关关掉了 */
  getQueueSettings: () => QueueSettings | undefined
  /** 真正重建任务，返回新 gid（重试次数要按新 gid 继承） */
  retryTask: (gid: string) => Promise<string>
  /** 重试成功后打一个标记，便于在速度曲线上对照失败/重试时刻 */
  recordRetryMarker: (label: string) => void
}

export interface AutoRetryQueue {
  /** 删除任务时取消尚未触发的重试，避免对已不存在的任务发起请求 */
  cancel(gid: string): void
  /** 清空全部排期与计数（清空任务列表、切换连接时） */
  clear(): void
  /** 扫描本次刷新“新掉进 stopped 的 error 任务”并排期 */
  schedule(
    stopped: readonly Aria2Task[],
    previousStopped: ReadonlySet<string>,
    previousActive: ReadonlySet<string>,
    previousWaiting: ReadonlySet<string>
  ): void
}

/**
 * 队列失败任务的自动重试调度。
 *
 * 为什么从 taskStore 里抽出来：这段逻辑同时维护三张表（次数、已排期、定时器）并回调
 * “重建任务”，埋在 store 里既没法单独验证定时器是否清理干净，也只能通过整个 store
 * 去间接测试。抽成工厂后 store 只负责注入依赖，调度本身可以用假定时器直接测。
 *
 * 这里刻意不直接 import useSettingsStore / useTrafficMonitor：依赖由调用方注入，
 * 模块被 import 时不会在 pinia 就绪前实例化 store，单测也无需 mock 整条 store 链。
 */
export function createAutoRetryQueue(deps: AutoRetryQueueDeps): AutoRetryQueue {
  // 重试会生成新 gid，所以计数挂在“新 gid”上：同一条任务的重试链据此累计次数
  const attempts = new Map<string, number>()
  const scheduled = new Set<string>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  function cancel(gid: string): void {
    const timer = timers.get(gid)
    if (timer !== undefined) clearTimeout(timer)
    timers.delete(gid)
    scheduled.delete(gid)
  }

  function clear(): void {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    scheduled.clear()
    attempts.clear()
  }

  function schedule(
    stopped: readonly Aria2Task[],
    previousStopped: ReadonlySet<string>,
    previousActive: ReadonlySet<string>,
    previousWaiting: ReadonlySet<string>
  ): void {
    const queue = deps.getQueueSettings()
    if (!queue?.retryEnabled) return

    const maxAttempts = Math.max(1, queue.retryMaxAttempts ?? 3)
    const delayMs = Math.max(0, queue.retryDelaySeconds ?? 30) * 1000

    for (const task of stopped) {
      if (task.status !== 'error') continue
      // 已经失败过的任务不再重复排期（历史失败任务在应用启动时也会出现在 stopped 里）
      if (previousStopped.has(task.gid)) continue
      // 只重试“刚才还在下载/排队”的任务，避免启动时把历史失败任务全部重试一遍
      if (!previousActive.has(task.gid) && !previousWaiting.has(task.gid)) continue
      if (scheduled.has(task.gid)) continue
      const attempt = attempts.get(task.gid) ?? 0
      if (attempt >= maxAttempts) continue

      const gid = task.gid
      scheduled.add(gid)
      const timer = setTimeout(() => {
        void (async () => {
          try {
            // 定时器等待期间用户可能关掉了开关，触发前再确认一次
            if (!deps.getQueueSettings()?.retryEnabled) return
            const newGid = await deps.retryTask(gid)
            attempts.set(newGid, attempt + 1)
            deps.recordRetryMarker(`${gid.slice(0, 6)} #${attempt + 1}`)
          } catch (error) {
            // 重试失败不能让定时器异常冒泡，只记录日志留给用户排查
            console.warn('Auto retry failed:', gid, error)
          } finally {
            scheduled.delete(gid)
            timers.delete(gid)
          }
        })()
      }, delayMs)
      timers.set(gid, timer)
    }
  }

  return { cancel, clear, schedule }
}
