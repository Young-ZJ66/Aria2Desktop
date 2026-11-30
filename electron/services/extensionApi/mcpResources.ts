/**
 * MCP 的 resource / prompt 两个只读表面。
 *
 * 与 tools 分开的原因：这两者不改变任何状态（不会下任务、不会删任务），
 * 只是把引擎快照包成 MCP 的 contents / messages 形状交给客户端；
 * 混在工具 switch 里会让"哪些调用是安全的"变得看不出来。
 */
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { ENGINE_RPC_TIMEOUT_MS } from './timeouts'

/** 读取 MCP resource：统一返回 application/json 文本 */
export async function readMcpResource(uri: string): Promise<Array<Record<string, unknown>>> {
  const settings = getSettingsFresh()
  const rpcOptions = activeRpcOptions(settings)
  const rpc = (m: string, p: unknown[] = []) =>
    callAria2Rpc({ ...rpcOptions, method: m, params: p, timeoutMs: ENGINE_RPC_TIMEOUT_MS })

  let data: unknown
  if (uri === 'aria2://status/global') {
    data = await rpc('aria2.getGlobalStat')
  } else if (uri === 'aria2://tasks/active') {
    data = await rpc('aria2.tellActive', [['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'bittorrent']])
  } else if (uri === 'aria2://tasks/waiting') {
    data = await rpc('aria2.tellWaiting', [0, 1000, ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'bittorrent']])
  } else if (uri === 'aria2://tasks/stopped') {
    data = await rpc('aria2.tellStopped', [0, 1000, ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'bittorrent', 'errorCode', 'errorMessage']])
  } else {
    throw new Error('Unknown resource URI: ' + uri)
  }
  return [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }]
}

/** 生成 MCP prompt：返回单个 user 消息，让客户端直接发起分析 */
export async function getMcpPrompt(name: string, rawArgs: unknown): Promise<Record<string, unknown>> {
  const args = typeof rawArgs === 'object' && rawArgs !== null ? (rawArgs as Record<string, unknown>) : {}
  if (name === 'download_summary') {
    const status = typeof args.status === 'string' ? args.status : 'all'
    return {
      description: 'Summarize current downloads, speeds and any failures',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: 'Use the Aria2 Desktop MCP tools to summarize the current "' + status + '" downloads: total count, aggregate speed, progress of each task, and any failed tasks with their error messages.'
        }
      }]
    }
  }
  if (name === 'diagnose_downloads') {
    const gid = typeof args.gid === 'string' ? args.gid : ''
    return {
      description: 'Diagnose slow or failed downloads using task and peer details',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: gid
            ? 'Use get_task_status, get_task_peers and get_task_servers for gid ' + gid + ', then explain why the download is slow or failed and suggest concrete fixes.'
            : 'List current downloads, identify any slow or failed tasks, inspect their peers and servers, then explain likely causes and concrete fixes.'
        }
      }]
    }
  }
  throw new Error('Unknown prompt: ' + name)
}
