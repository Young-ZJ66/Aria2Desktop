/**
 * 指标与队列视图：/api/status、/api/queue 与 SSE 每帧共用同一份结构。
 *
 * 刻意不缓存：aria2 全局统计与任务列表都是本机 RPC，毫秒级返回；缓存反而让页面看到过期数字。
 */
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import type { TaskSummary } from './webConsoleTypes'

function fileName(filePath: unknown): string {
  return String(filePath || '').split(/[\\/]/).pop() || ''
}

/** 文件所在目录的名字：路径按分隔符拆开后取倒数第二段，Windows 与 POSIX 写法都认 */
function parentDirName(filePath: unknown): string {
  const parts = String(filePath || '').split(/[\\/]/).filter(part => part !== '')
  return parts.length >= 2 ? parts[parts.length - 2] : ''
}

/**
 * aria2 任务 → 前端精简结构（单文件取文件名；多文件种子取种子名；回退首个 URI）。
 *
 * 多文件种子的 files[0].path 是列表里第一个文件，又长又没辨识度，aria2 的种子名才是用户认任务用的，
 * 所以 tell* 的字段清单里必须带上 bitTorrent。元数据种子的 name 为空，此时取文件所在目录名
 * ——下载目录通常就是按种子名建的。
 */
export function mapAria2Task(task: Record<string, unknown>): TaskSummary {
  const files = Array.isArray(task.files) ? task.files as { path?: string; uris?: { uri?: string }[] }[] : []
  const bitTorrent = task.bitTorrent && typeof task.bitTorrent === 'object' ? (task.bitTorrent as { name?: unknown }) : null
  const torrentName = bitTorrent && files.length > 1
    ? String(bitTorrent.name ?? '').trim() || parentDirName(files[0]?.path)
    : ''
  const name = torrentName || fileName(files[0]?.path) || files[0]?.uris?.[0]?.uri || String(task.gid)
  return {
    gid: String(task.gid),
    status: String(task.status),
    name,
    totalLength: String(task.totalLength ?? '0'),
    completedLength: String(task.completedLength ?? '0'),
    downloadSpeed: String(task.downloadSpeed ?? '0')
  }
}

/** aria2 tell* 的字段清单：多文件种子要靠 bitTorrent.name 才能给出有辨识度的任务名 */
const TASK_FIELDS = ['gid', 'status', 'files', 'bitTorrent', 'totalLength', 'completedLength', 'downloadSpeed']

/** 一次性拉齐三类任务与全局统计（/api/status 与 SSE 帧共用同一份结构） */
export async function buildStatusSnapshot(): Promise<Record<string, unknown>> {
  const [globalStat, active, waiting, stopped] = await Promise.all([
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.getGlobalStat' }),
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.tellActive', params: [TASK_FIELDS] }),
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.tellWaiting', params: [0, 100, TASK_FIELDS] }),
    callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.tellStopped', params: [0, 100, TASK_FIELDS] })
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
  const waiting = (await callAria2Rpc({
    ...activeRpcOptions(),
    method: 'aria2.tellWaiting',
    params: [0, 100, TASK_FIELDS]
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
