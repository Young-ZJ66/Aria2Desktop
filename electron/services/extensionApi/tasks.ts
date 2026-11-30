/**
 * /api/status 与 /api/tasks 的数据组装，以及任务控制动作（pause / resume / remove）。
 *
 * 为什么这几件事单独成模块：它们只读引擎、只动任务，与鉴权/配对/MCP 完全无关；
 * 且失败语义统一——引擎不可用时一律 200 + { ok:false, code:'engine_unavailable' }，
 * 让扩展按错误码提示用户，而不是把 5xx 当成"接口坏了"。
 */
import type { ScopedLogger } from '../../utils/logger'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { pickTaskName } from '../../utils/mcpCore'
import { ENGINE_RPC_TIMEOUT_MS } from './timeouts'

/** 需要实例提供的只有日志与注入的依赖 */
export interface TaskHost {
  logger: ScopedLogger
  deps: {
    getAppVersion: () => string
    getEngineProcessInfo: () => { isRunning: boolean; pid?: number }
  }
}

/**
 * GET /api/status：应用版本、引擎进程状态与版本、当前下载目录。
 * 扩展版本已在鉴权后由 recordExtensionConnection 记录（见路由层），这里不再重复读头，
 * 避免两处各记一份、日志翻倍。
 */
export async function buildStatusResponse(host: TaskHost): Promise<Record<string, unknown>> {
  const settings = getSettingsFresh()
  const info = host.deps.getEngineProcessInfo()

  let engineVersion = ''
  if (info.isRunning) {
    try {
      const result = await callAria2Rpc({
        ...activeRpcOptions(settings),
        method: 'aria2.getVersion',
        timeoutMs: ENGINE_RPC_TIMEOUT_MS
      }) as { version?: string } | undefined
      engineVersion = result?.version ?? ''
    } catch {
      // 进程在跑但 RPC 暂时取不到版本（刚启动/正忙）：不影响 running 判定
    }
  }

  return {
    ok: true,
    appVersion: host.deps.getAppVersion(),
    engine: {
      running: info.isRunning,
      pid: info.pid ?? null,
      version: engineVersion
    },
    downloadDir: settings?.aria2?.downloadDir || settings?.download?.defaultDir || ''
  }
}

/**
 * GET /api/tasks：aria2 任务快照（D-06 新增，受 tasks:read scope 保护）。
 *
 * 形状对齐扩展侧已有的 getTasksSnapshot()：{ tasks, stats }。
 * 之所以不复用 MCP 的 list_tasks：那边返回给模型的是文本，这里是给扩展渲染的 JSON，
 * 字段与 aria2 原始键保持一致（扩展已经有 taskDisplayName/normalizeTask 在做映射）。
 */
export async function buildTasksSnapshot(host: TaskHost): Promise<Record<string, unknown>> {
  const settings = getSettingsFresh()
  const rpc = (method: string, params: unknown[] = []) =>
    callAria2Rpc({ ...activeRpcOptions(settings), method, params, timeoutMs: ENGINE_RPC_TIMEOUT_MS })

  const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'bittorrent', 'errorCode', 'errorMessage']
  const fetchList = async (method: string, extra: unknown[] = []): Promise<Array<Record<string, unknown>>> => {
    const list = (await rpc(method, [...extra, keys])) as Array<Record<string, unknown>> | undefined
    return (list ?? []).map((task) => ({
      gid: task.gid,
      status: task.status,
      name: pickTaskName(task as Parameters<typeof pickTaskName>[0]),
      totalLength: task.totalLength,
      completedLength: task.completedLength,
      downloadSpeed: task.downloadSpeed,
      files: task.files,
      bittorrent: task.bittorrent,
      errorCode: task.errorCode,
      errorMessage: task.errorMessage
    }))
  }

  try {
    const [active, waiting, stopped, globalStat] = await Promise.all([
      fetchList('aria2.tellActive'),
      fetchList('aria2.tellWaiting', [0, 100]),
      fetchList('aria2.tellStopped', [0, 100]),
      rpc('aria2.getGlobalStat') as Promise<Record<string, unknown> | undefined>
    ])
    return {
      ok: true,
      tasks: [...active, ...waiting, ...stopped],
      stats: {
        downloadSpeed: globalStat?.downloadSpeed ?? '0',
        uploadSpeed: globalStat?.uploadSpeed ?? '0',
        numActive: globalStat?.numActive ?? '0',
        numWaiting: globalStat?.numWaiting ?? '0',
        numStopped: globalStat?.numStopped ?? '0'
      }
    }
  } catch (error) {
    // 引擎未启动/RPC 不可用：与 /api/add 一致用 200 + ok:false，让扩展按错误码提示
    const message = error instanceof Error ? error.message : String(error)
    host.logger.warn(`读取任务列表失败: ${message}`)
    return { ok: false, code: 'engine_unavailable', error: message }
  }
}

/**
 * POST /api/task：对 aria2 任务执行 pause / resume / remove（受 tasks:control scope 保护）。
 * remove 与 aria2 一致：从队列移除，**不删**已下载文件。
 */
export async function applyTaskAction(
  host: TaskHost,
  action: 'pause' | 'resume' | 'remove',
  gid: string
): Promise<{ ok: boolean; code?: string; error?: string }> {
  const settings = getSettingsFresh()
  const rpc = (method: string, params: unknown[] = []) =>
    callAria2Rpc({ ...activeRpcOptions(settings), method, params, timeoutMs: ENGINE_RPC_TIMEOUT_MS })

  try {
    if (action === 'pause') await rpc('aria2.pause', [gid])
    else if (action === 'resume') await rpc('aria2.unpause', [gid])
    else {
      await rpc('aria2.remove', [gid])
      // remove 只是停止下载，结果仍留在 stopped 列表里；再清一次结果才真正从列表消失
      try {
        await rpc('aria2.removeDownloadResult', [gid])
      } catch {
        // 已经不在结果列表里（例如刚完成）时忽略
      }
    }
    return { ok: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    host.logger.warn(`任务操作 ${action} 失败: ${message}`)
    return { ok: false, code: 'engine_unavailable', error: message }
  }
}
