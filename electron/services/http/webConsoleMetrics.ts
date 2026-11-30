/**
 * 指标与队列视图：/api/status、/api/queue 与 SSE 每帧共用同一份结构。
 *
 * 刻意不缓存：aria2 全局统计与任务列表都是本机 RPC，毫秒级返回；缓存反而让页面看到过期数字。
 */
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import type { TaskSummary } from './webConsoleTypes'

/** aria2 任务 → 前端精简结构（名称取文件名，回退首个 URI） */
export function mapAria2Task(task: Record<string, unknown>): TaskSummary {
  const files = Array.isArray(task.files) ? task.files as { path?: string; uris?: { uri?: string }[] }[] : []
  const name = files[0]?.path?.split(/[\\/]/).pop() || files[0]?.uris?.[0]?.uri || String(task.gid)
  return {
    gid: String(task.gid),
    status: String(task.status),
    name,
    totalLength: String(task.totalLength ?? '0'),
    completedLength: String(task.completedLength ?? '0'),
    downloadSpeed: String(task.downloadSpeed ?? '0')
  }
}

/** 一次性拉齐三类任务与全局统计（/api/status 与 SSE 帧共用同一份结构） */
export async function buildStatusSnapshot(): Promise<Record<string, unknown>> {
  const fields = ['gid', 'status', 'files', 'totalLength', 'completedLength', 'downloadSpeed']
  const [globalStat, active, waiting, stopped] = await Promise.all([
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.getGlobalStat' }),
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.tellActive', params: [fields] }),
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.tellWaiting', params: [0, 100, fields] }),
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.tellStopped', params: [0, 100, fields] })
  ])
  return {
    globalStat,
    active: (active as Record<string, unknown>[]).map(task => mapAria2Task(task)),
    waiting: (waiting as Record<string, unknown>[]).map(task => mapAria2Task(task)),
    stopped: (stopped as Record<string, unknown>[]).map(task => mapAria2Task(task))
  }
}

/**
 * 队列只读视图（GET /api/queue）：队列设置 + 等待中的任务。
 *
 * 只读是刻意的：桌面端的最大并发数同样只读（D-27），改并发要回桌面设置，
 * 免得手机上一个误触把整台机器的下载并发改掉。
 * 设置取本地 settings.queue；任务取 aria2 的 waiting 列表（不含已停止）。
 */
export async function buildQueueSnapshot(): Promise<Record<string, unknown>> {
  const queue = getSettingsFresh()?.queue ?? {}
  const fields = ['gid', 'status', 'files', 'totalLength', 'completedLength', 'downloadSpeed']
  const waiting = (await callAria2Rpc({
    ...activeRpcOptions(),
    method: 'aria2.tellWaiting',
    params: [0, 100, fields]
  })) as Record<string, unknown>[]
  const tasks = waiting.map(task => mapAria2Task(task))
  return {
    settings: {
      maxConcurrent: Number(queue.maxConcurrent ?? 5),
      retryEnabled: queue.retryEnabled === true,
      retryMaxAttempts: Number(queue.retryMaxAttempts ?? 3),
      retryDelaySeconds: Number(queue.retryDelaySeconds ?? 30)
    },
    tasks,
    total: tasks.length
  }
}
