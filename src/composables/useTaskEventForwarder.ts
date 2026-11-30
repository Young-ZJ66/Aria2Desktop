import type { Aria2Service } from '@/services/aria2Service'
import type { Aria2ClientEvent } from '@/services/aria2Client'

export type DownloadCompleteCallback = (gid: string) => void
export type DownloadErrorCallback = (gid: string) => void
/** 主进程插件订阅的三类下载事件 */
type PluginDownloadEventKind = 'downloadComplete' | 'downloadStart' | 'downloadError'

export interface TaskEventForwarderDeps {
  /** 刷新任务列表：回调触发前要保证列表已是最新 */
  loadAllTasks: () => Promise<void>
  /** 是否正在轮询；是则事件只标记补刷，避免并发刷新互相覆盖 */
  isLoading: () => boolean
  /** 标记“本轮刷新结束后再补刷一次” */
  markNeedsReload: () => void
  /** gid → 任务名；插件事件需要带上名字，找不到时返回空串 */
  resolveTaskName: (gid: string) => string
}

export interface TaskEventForwarder {
  bind(service: Aria2Service): void
  unbind(service: Aria2Service): void
  onDownloadComplete(callback: DownloadCompleteCallback): () => void
  onDownloadError(callback: DownloadErrorCallback): () => void
}

/** 需要触发“任务列表刷新”的下载事件 */
const DOWNLOAD_EVENTS: Aria2ClientEvent[] = [
  'downloadStart',
  'downloadPause',
  'downloadStop',
  'downloadComplete',
  'downloadError'
]

/** 从事件负载里尽量取出 gid，取不到返回空串（事件负载类型在客户端侧是 unknown） */
function extractGid(event: unknown): string {
  if (typeof event !== 'object' || event === null) return ''
  const gid = (event as { gid?: unknown }).gid
  return typeof gid === 'string' ? gid : ''
}

/**
 * 下载事件 → 列表刷新 → 回调 → 主进程插件转发。
 *
 * 为什么从 taskStore 里抽出来：这段代码同时做三件事——给 service 接线（还带重连时的
 * 先解绑后绑定）、维护两个回调注册表、把事件转给主进程的插件系统。混在 store 的
 * setup 里既看不住监听器数量，也无法单独验证“先刷新再回调”的顺序。抽成工厂后
 * store 只在 service 变化时 bind/unbind。
 *
 * 插件转发必须留在渲染层：aria2 通知走渲染进程的 WebSocket，而插件运行在主进程，
 * 少了这层转发，插件文档里的 onDownloadComplete / onDownloadStart / onDownloadError
 * 永远不会触发。
 */
export function createTaskEventForwarder(deps: TaskEventForwarderDeps): TaskEventForwarder {
  const completeCallbacks: DownloadCompleteCallback[] = []
  const errorCallbacks: DownloadErrorCallback[] = []

  function handleDownloadEvent(): void {
    // 轮询进行中不重复刷新，只记下“结束后再刷一次”，避免两份结果互相覆盖
    if (deps.isLoading()) {
      deps.markNeedsReload()
      return
    }
    void deps.loadAllTasks()
  }

  function notifyPlugins(kind: PluginDownloadEventKind, gid: string): void {
    if (!gid) return
    try {
      window.electronAPI?.notifyDownloadEvent?.(kind, gid, deps.resolveTaskName(gid))
    } catch (error) {
      // 插件通知失败不应影响任务列表本身
      console.warn('Failed to notify plugins:', error)
    }
  }

  async function handleDownloadComplete(event: unknown): Promise<void> {
    // 先等列表刷新完成，回调拿到的才是最新数据（任务名等）
    await deps.loadAllTasks()
    const gid = extractGid(event)
    for (const callback of completeCallbacks) {
      try {
        callback(gid)
      } catch (error) {
        console.warn('Download complete callback failed:', error)
      }
    }
    notifyPlugins('downloadComplete', gid)
  }

  function handleDownloadStart(event: unknown): void {
    handleDownloadEvent()
    notifyPlugins('downloadStart', extractGid(event))
  }

  async function handleDownloadError(event: unknown): Promise<void> {
    await deps.loadAllTasks()
    const gid = extractGid(event)
    for (const callback of errorCallbacks) {
      try {
        callback(gid)
      } catch (error) {
        console.warn('Download error callback failed:', error)
      }
    }
    notifyPlugins('downloadError', gid)
  }

  function onDownloadComplete(callback: DownloadCompleteCallback): () => void {
    completeCallbacks.push(callback)
    return () => {
      const index = completeCallbacks.indexOf(callback)
      if (index > -1) completeCallbacks.splice(index, 1)
    }
  }

  function onDownloadError(callback: DownloadErrorCallback): () => void {
    errorCallbacks.push(callback)
    return () => {
      const index = errorCallbacks.indexOf(callback)
      if (index > -1) errorCallbacks.splice(index, 1)
    }
  }

  function bind(service: Aria2Service): void {
    DOWNLOAD_EVENTS.forEach(event => service.on(event, handleDownloadEvent))
    // 三个事件还要额外做专属处理（等刷新完成、通知插件），
    // 先把通用刷新监听摘掉，否则同一事件会触发两次刷新
    service.off('downloadComplete', handleDownloadEvent)
    service.on('downloadComplete', handleDownloadComplete)
    service.off('downloadStart', handleDownloadEvent)
    service.on('downloadStart', handleDownloadStart)
    service.off('downloadError', handleDownloadEvent)
    service.on('downloadError', handleDownloadError)
    // BT 任务在“下载完成（进入做种）”时发的是 onBtDownloadComplete，
    // 要等做种结束才会发 onDownloadComplete；不接线的话 BT 下载完成既无通知
    // 也不计入下载量统计（seed-ratio 达标可能要很久）
    service.off('btDownloadComplete', handleDownloadComplete)
    service.on('btDownloadComplete', handleDownloadComplete)
  }

  function unbind(service: Aria2Service): void {
    DOWNLOAD_EVENTS.forEach(event => service.off(event, handleDownloadEvent))
    service.off('downloadComplete', handleDownloadComplete)
    service.off('downloadStart', handleDownloadStart)
    service.off('downloadError', handleDownloadError)
    service.off('btDownloadComplete', handleDownloadComplete)
  }

  return { bind, unbind, onDownloadComplete, onDownloadError }
}
