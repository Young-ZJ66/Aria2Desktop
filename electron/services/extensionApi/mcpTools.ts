/**
 * MCP 工具实现：把「添加/查询/诊断/控制下载」翻译成 aria2 RPC。
 *
 * 单独成文件的原因：这 20 多个 case 是纯"工具名 → 引擎调用"的映射，
 * 既不参与鉴权也不参与协议分发；混在 server 类里时它占了全文件近四分之一，
 * 改任何一个工具都要在噪声里定位。
 *
 * 两条不可放松的约束：
 * - URL 一律走 isAllowedDownloadUri 白名单（与 /api/add 同一条规则）；
 * - 所有失败都翻译成 buildToolErrorResult，让模型读到原因，而不是协议错误。
 */
import type { ScopedLogger } from '../../utils/logger'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { isAllowedDownloadUri, sanitizeDownloadFileName } from '../../utils/extensionApiCore'
import {
  buildToolErrorResult,
  buildToolTextResult,
  optNumber,
  optString,
  pickTaskName
} from '../../utils/mcpCore'
import { buildAdd } from './add'
import { ENGINE_RPC_TIMEOUT_MS } from './timeouts'

/** 只需要日志（add_download 的失败原因要落到主进程日志） */
export interface McpToolHost {
  logger: ScopedLogger
}

/** MCP 工具实现：只覆盖下载管理，URL 走既有白名单 */
export async function callMcpTool(
  host: McpToolHost,
  toolName: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const settings = getSettingsFresh()
  const rpcOptions = activeRpcOptions(settings)
  const rpc = (m: string, p: unknown[] = []) =>
    callAria2Rpc({ ...rpcOptions, method: m, params: p, timeoutMs: ENGINE_RPC_TIMEOUT_MS })

  try {
    switch (toolName) {
      case 'add_download': {
        const url = optString(args, 'url')
        if (url === undefined) return buildToolErrorResult('url is required')
        if (url === null) return buildToolErrorResult('url must be a string')
        if (!isAllowedDownloadUri(url)) {
          return buildToolErrorResult('URL is not allowed (only http/https/ftp/sftp/magnet are supported)')
        }
        const fileName = optString(args, 'fileName')
        if (fileName === null) return buildToolErrorResult('fileName must be a string')
        const options: Record<string, string> = {}
        if (fileName) {
          const safeName = sanitizeDownloadFileName(fileName)
          if (safeName) options.out = safeName
        }
        const gid = await rpc('aria2.addUri', [[url], options])
        return buildToolTextResult('Download added. gid=' + String(gid))
      }

      case 'resolve_and_download': {
        const url = optString(args, 'url')
        if (url === undefined) return buildToolErrorResult('url is required')
        if (url === null) return buildToolErrorResult('url must be a string')
        const fileName = optString(args, 'fileName')
        if (fileName === null) return buildToolErrorResult('fileName must be a string')
        const result = await buildAdd(host, url, fileName, undefined)
        if (result.status !== 200) {
          return buildToolErrorResult(String(result.payload.error ?? 'Failed to add download'))
        }
        return buildToolTextResult(JSON.stringify(result.payload, null, 2))
      }

      case 'list_tasks': {
        // 注意顺序：先判 null（类型非法）再回落默认值，否则 '?? default' 会把类型错误吞掉
        const rawStatus = optString(args, 'status')
        if (rawStatus === null) return buildToolErrorResult('status must be a string')
        const status = rawStatus ?? 'default'
        const limitRaw = optNumber(args, 'limit', 20)
        if (limitRaw === null) return buildToolErrorResult('limit must be a number')
        const limit = Math.min(Math.max(limitRaw, 1), 100)
        const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'bittorrent']

        const fetchList = async (m: string, extra: unknown[] = []): Promise<Array<Record<string, unknown>>> => {
          const list = (await rpc(m, [...extra, keys])) as Array<Record<string, unknown>>
          return (list ?? []).slice(0, limit).map(t => ({
            gid: t.gid,
            status: t.status,
            name: pickTaskName(t as Parameters<typeof pickTaskName>[0]),
            size: t.totalLength,
            completed: t.completedLength,
            speed: t.downloadSpeed
          }))
        }

        let tasks: Array<Record<string, unknown>>
        if (status === 'active') tasks = await fetchList('aria2.tellActive')
        else if (status === 'waiting') tasks = await fetchList('aria2.tellWaiting', [0, limit])
        else if (status === 'stopped') tasks = await fetchList('aria2.tellStopped', [0, limit])
        else if (status === 'all') {
          const [a, w, s] = await Promise.all([
            fetchList('aria2.tellActive'),
            fetchList('aria2.tellWaiting', [0, limit]),
            fetchList('aria2.tellStopped', [0, limit])
          ])
          // 三类各取 limit 后再整体截断，避免 all 返回超过用户要求的条数
          tasks = [...a, ...w, ...s].slice(0, limit)
        } else {
          const [a, w] = await Promise.all([fetchList('aria2.tellActive'), fetchList('aria2.tellWaiting', [0, limit])])
          tasks = [...a, ...w].slice(0, limit)
        }
        return buildToolTextResult(JSON.stringify({ count: tasks.length, tasks }, null, 2))
      }

      case 'get_download_overview': {
        const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'errorCode', 'errorMessage', 'bittorrent']
        const [stat, active, waiting, stopped] = (await Promise.all([
          rpc('aria2.getGlobalStat'),
          rpc('aria2.tellActive', [keys]),
          rpc('aria2.tellWaiting', [0, 20, keys]),
          rpc('aria2.tellStopped', [0, 20, keys])
        ])) as [
          Record<string, unknown>,
          Array<Record<string, unknown>>,
          Array<Record<string, unknown>>,
          Array<Record<string, unknown>>
        ]
        const summarize = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
          (Array.isArray(rows) ? rows : []).slice(0, 20).map(task => ({
            gid: task.gid,
            status: task.status,
            name: pickTaskName(task as Parameters<typeof pickTaskName>[0]),
            size: task.totalLength,
            completed: task.completedLength,
            speed: task.downloadSpeed,
            errorCode: task.errorCode,
            errorMessage: task.errorMessage
          }))
        return buildToolTextResult(JSON.stringify({
          global: {
            downloadSpeed: stat.downloadSpeed,
            uploadSpeed: stat.uploadSpeed,
            numActive: stat.numActive,
            numWaiting: stat.numWaiting,
            numStopped: stat.numStopped
          },
          active: summarize(active),
          waiting: summarize(waiting),
          stopped: summarize(stopped)
        }, null, 2))
      }

      case 'get_download_status': {
        const gid = optString(args, 'gid')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        if (gid) {
          const task = (await rpc('aria2.tellStatus', [gid, [
            'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed',
            'connections', 'numSeeders', 'dir', 'files', 'errorCode', 'errorMessage'
          ]])) as Record<string, unknown>
          return buildToolTextResult(JSON.stringify(task, null, 2))
        }
        const stat = (await rpc('aria2.getGlobalStat')) as Record<string, unknown>
        return buildToolTextResult(
          JSON.stringify({
            downloadSpeed: stat.downloadSpeed,
            uploadSpeed: stat.uploadSpeed,
            numActive: stat.numActive,
            numWaiting: stat.numWaiting,
            numStopped: stat.numStopped
          })
        )
      }

      case 'get_task_status': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        const task = (await rpc('aria2.tellStatus', [gid, [
          'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed',
          'connections', 'numSeeders', 'dir', 'files', 'errorCode', 'errorMessage', 'bittorrent'
        ]])) as Record<string, unknown>
        return buildToolTextResult(JSON.stringify(task, null, 2))
      }

      case 'diagnose_task': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        const [statusResult, serversResult, peersResult] = await Promise.allSettled([
          rpc('aria2.tellStatus', [gid, [
            'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed',
            'connections', 'numSeeders', 'dir', 'files', 'errorCode', 'errorMessage', 'bittorrent'
          ]]),
          rpc('aria2.getServers', [gid]),
          rpc('aria2.getPeers', [gid])
        ])
        if (statusResult.status === 'rejected') throw statusResult.reason
        const task = statusResult.value as Record<string, unknown>
        const servers = serversResult.status === 'fulfilled' && Array.isArray(serversResult.value)
          ? serversResult.value as Array<Record<string, unknown>>
          : []
        const peers = peersResult.status === 'fulfilled' && Array.isArray(peersResult.value)
          ? peersResult.value as Array<Record<string, unknown>>
          : []
        const total = Number(task.totalLength ?? 0)
        const completed = Number(task.completedLength ?? 0)
        const progress = total > 0 ? Math.round((completed / total) * 100) : null
        const status = String(task.status ?? '')
        const speed = Number(task.downloadSpeed ?? 0)
        const connections = Number(task.connections ?? 0)
        const suggestions: string[] = []
        if (status === 'error') {
          suggestions.push('Download failed with errorCode=' + String(task.errorCode) + ': ' + String(task.errorMessage ?? 'unknown error'))
          suggestions.push('Check the source URL and retry; aria2 can usually resume a partially downloaded file.')
        } else if (status === 'complete') {
          suggestions.push('Download completed; no action needed.')
        } else if (status === 'paused') {
          suggestions.push('Task is paused; call resume_task to continue.')
        } else if (status === 'waiting') {
          suggestions.push('Task is queued; it starts when a concurrency slot is free.')
        } else if (status === 'active') {
          if (speed === 0 && connections === 0) suggestions.push('No data is flowing: check the URL or wait for peers/servers.')
          else if (speed === 0) suggestions.push('Connections exist but speed is 0: the server may be throttling or not sending data.')
          else suggestions.push('Download is progressing normally.')
        }
        if (servers.length === 0 && status !== 'complete') {
          suggestions.push('No file servers are reported; this is normal for BitTorrent tasks but suspicious for HTTP downloads.')
        }
        return buildToolTextResult(JSON.stringify({
          gid,
          status,
          name: pickTaskName(task as Parameters<typeof pickTaskName>[0]),
          progress,
          errorCode: task.errorCode,
          errorMessage: task.errorMessage,
          downloadSpeed: task.downloadSpeed,
          totalLength: task.totalLength,
          completedLength: task.completedLength,
          connections: task.connections,
          numSeeders: task.numSeeders,
          serversCount: servers.length,
          servers: servers.slice(0, 10),
          peersCount: peers.length,
          peers: peers.slice(0, 20),
          suggestions
        }, null, 2))
      }

      case 'pause_task':
      case 'resume_task': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        await rpc(toolName === 'pause_task' ? 'aria2.pause' : 'aria2.unpause', [gid])
        return buildToolTextResult((toolName === 'pause_task' ? 'Paused' : 'Resumed') + ' task ' + gid)
      }

      case 'remove_task': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        // 只移除任务与结果记录，不删除磁盘文件（MCP 不暴露文件系统操作）
        try {
          await rpc('aria2.remove', [gid])
        } catch {
          // 已停止的任务 remove 会失败，继续尝试清结果
        }
        await rpc('aria2.removeDownloadResult', [gid])
        return buildToolTextResult('Removed task ' + gid + ' (downloaded files were kept)')
      }

      case 'pause_all': {
        await rpc('aria2.pauseAll')
        return buildToolTextResult('All active tasks paused')
      }

      case 'resume_all': {
        await rpc('aria2.unpauseAll')
        return buildToolTextResult('All paused tasks resumed')
      }

      case 'set_speed_limit': {
        const download = optNumber(args, 'download', -1)
        if (download === null || download < 0) return buildToolErrorResult('download must be a non-negative number')
        const upload = optNumber(args, 'upload', -1)
        if (upload === null || (upload !== -1 && upload < 0)) {
          return buildToolErrorResult('upload must be a non-negative number')
        }
        const options: Record<string, string> = { 'max-overall-download-limit': String(Math.floor(download)) }
        if (upload !== -1) options['max-overall-upload-limit'] = String(Math.floor(upload))
        await rpc('aria2.changeGlobalOption', [options])
        return buildToolTextResult('Speed limit set: download=' + options['max-overall-download-limit'] + ' B/s' + (upload !== -1 ? ', upload=' + options['max-overall-upload-limit'] + ' B/s' : ''))
      }

      case 'get_global_stats': {
        const stat = (await rpc('aria2.getGlobalStat')) as Record<string, unknown>
        return buildToolTextResult(JSON.stringify(stat, null, 2))
      }

      case 'get_version': {
        const version = await rpc('aria2.getVersion')
        return buildToolTextResult(JSON.stringify(version, null, 2))
      }

      case 'get_session_info': {
        const info = await rpc('aria2.getSessionInfo')
        return buildToolTextResult(JSON.stringify(info, null, 2))
      }

      case 'get_task_peers': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        const peers = await rpc('aria2.getPeers', [gid])
        return buildToolTextResult(JSON.stringify(peers, null, 2))
      }

      case 'get_task_servers': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        const servers = await rpc('aria2.getServers', [gid])
        return buildToolTextResult(JSON.stringify(servers, null, 2))
      }

      case 'get_task_files': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        const files = await rpc('aria2.tellStatus', [gid, ['gid', 'status', 'dir', 'files', 'bittorrent']])
        return buildToolTextResult(JSON.stringify(files, null, 2))
      }

      case 'change_task_position': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        // schema 里 position 是 required：缺参数必须报错，不能悄悄按 0 处理
        // （否则模型少传一个字段就会把任务挪到队首，行为与声明不一致）
        if (args.position === undefined || args.position === null) return buildToolErrorResult('position is required')
        const position = optNumber(args, 'position', -1)
        if (position === null || position < 0) return buildToolErrorResult('position must be a non-negative number')
        const rawHow = optString(args, 'how')
        if (rawHow === null) return buildToolErrorResult('how must be POS_SET, POS_CUR or POS_END')
        const how = rawHow ?? 'POS_SET'
        if (how !== 'POS_SET' && how !== 'POS_CUR' && how !== 'POS_END') {
          return buildToolErrorResult('how must be POS_SET, POS_CUR or POS_END')
        }
        const result = await rpc('aria2.changePosition', [gid, position, how])
        return buildToolTextResult('Task ' + gid + ' moved; new position=' + String(result))
      }

      case 'set_task_speed_limit': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        const options: Record<string, string> = {}
        if (args.download !== undefined) {
          const download = optNumber(args, 'download', -1)
          if (download === null || download < 0) return buildToolErrorResult('download must be a non-negative number')
          options['max-download-limit'] = String(Math.floor(download))
        }
        if (args.upload !== undefined) {
          const upload = optNumber(args, 'upload', -1)
          if (upload === null || upload < 0) return buildToolErrorResult('upload must be a non-negative number')
          options['max-upload-limit'] = String(Math.floor(upload))
        }
        if (Object.keys(options).length === 0) return buildToolErrorResult('download or upload is required')
        await rpc('aria2.changeOption', [gid, options])
        return buildToolTextResult('Task ' + gid + ' speed limit updated: ' + JSON.stringify(options))
      }

      case 'set_max_concurrent': {
        const value = optNumber(args, 'value', 0)
        if (value === null || value < 1 || value > 50) return buildToolErrorResult('value must be between 1 and 50')
        await rpc('aria2.changeGlobalOption', [{ 'max-concurrent-downloads': String(value) }])
        return buildToolTextResult('Maximum concurrent downloads set to ' + value)
      }

      case 'get_global_options': {
        const options = await rpc('aria2.getGlobalOption')
        return buildToolTextResult(JSON.stringify(options, null, 2))
      }

      case 'purge_download_result': {
        const gid = optString(args, 'gid')
        if (gid === undefined) return buildToolErrorResult('gid is required')
        if (gid === null) return buildToolErrorResult('gid must be a string')
        await rpc('aria2.removeDownloadResult', [gid])
        return buildToolTextResult('Removed result entry for ' + gid)
      }

      case 'save_session': {
        await rpc('aria2.saveSession')
        return buildToolTextResult('Download session saved')
      }

      default:
        return buildToolErrorResult('Unknown tool: ' + toolName)
    }
  } catch (error) {
    return buildToolErrorResult(error instanceof Error ? error.message : String(error))
  }
}
