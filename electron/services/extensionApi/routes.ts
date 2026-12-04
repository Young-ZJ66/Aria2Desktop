/**
 * 扩展接口的路由表。
 *
 * 这里的**顺序即安全语义**，改动前务必读完：
 * ① 无法解析的请求目标 → 400（在任何鉴权之前，异常不能逃逸到主进程）；
 * ② /api/pair 是唯一免密端点，必须在鉴权闸门之前（它自己校验 Origin + 用户点击）；
 * ③ 鉴权失败统一 401，不区分"密钥错"与"来源非法"，不给探测者额外信息；
 * ④ 鉴权通过后才记录扩展版本（否则未授权请求也能点亮"已连接"）；
 * ⑤ 非 GET/POST 一律 405，之后每个端点再按各自 method + scope 二次校验。
 *
 * 把路由单独成文件，是为了让上面这五条能一眼看全；此前它和 MCP 工具实现、
 * 配对弹窗、流媒体逻辑挤在一个 1681 行的类里，改一处顺序要在噪声中核对半天。
 */
import type http from 'node:http'
import type { ScopedLogger } from '../../utils/logger'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import type { ExtensionTokenStore } from '../../utils/extensionTokenStore'
import {
  isAllowedDownloadUri,
  isAuthorizedExtensionRequestWithToken,
  parseRequestPathname,
  type ExtensionPairingInfo
} from '../../utils/extensionApiCore'
import { MCP_ERROR_CODES, mcpError } from '../../utils/mcpCore'
import { listStreamTasks, type StreamDownloadEvent } from '../streamDownloadService'
import { readJsonBody } from './body'
import { requireScope } from './scope'
import { resolveForUrl, buildAdd } from './add'
import { buildStatusResponse, buildTasksSnapshot, applyTaskAction } from './tasks'
import { startStreamForUrl, applyStreamTaskAction } from './stream'
import { handleMcpRequest } from './mcpProtocol'
import { handlePairingRequest } from './pairing'

/** 路由需要的宿主能力：token 仓库、监听重载、连接记录，以及注入的依赖 */
export interface RouteHost {
  logger: ScopedLogger
  send(res: http.ServerResponse, status: number, payload: unknown): void
  store(): ExtensionTokenStore
  apply(): void
  recordExtensionConnection(req: http.IncomingMessage): void
  deps: {
    getAppVersion(): string
    getEngineProcessInfo(): { isRunning: boolean; pid?: number }
    confirmPairing(): Promise<boolean>
    confirmPairingWithInfo?(info: ExtensionPairingInfo): Promise<boolean>
    sendStreamEvent(event: StreamDownloadEvent): void
  }
}

export async function handleExtensionRequest(
  host: RouteHost,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  // 请求目标不可解析时（绝对形式的 http://[、协议相对的 //[ 等）直接 400：
  // 判定本体在 extensionApiCore.parseRequestPathname（纯函数、有回归用例），
  // 因为本函数位于任何鉴权之前，异常一旦逃出去就是主进程级故障（见 start() 的兜底说明）。
  const pathname = parseRequestPathname(req.url)
  if (pathname === null) {
    host.logger.warn('拒绝无法解析的请求目标')
    host.send(res, 400, { ok: false, code: 'bad_request', error: 'Bad Request' })
    return
  }

  // /api/pair 是唯一免密端点：必须在鉴权闸门**之前**处理，
  // 来源校验从严（仅扩展源）+ 用户确认兜底，见 pairing 模块的注释
  if (pathname === '/api/pair') {
    await handlePairingRequest(host, req, res)
    return
  }

  // 密钥每次都直读（settings 的 secret 变化后必须立即生效，不能吃到缓存值）。
  // 扩展与内置引擎的直连回退共用这个密钥，因此保持本机引擎语义，不跟随远程预设。
  const secret = getSettingsFresh()?.aria2?.secret ?? ''
  // 两条凭据路径（D-06）：配对签发的受限 token（带 scope）优先，其次是用户手填的 RPC 密钥。
  // 后者是 1.4 及更早版本的手动配置方式，必须继续可用，否则老用户升级后扩展直接断连。
  const auth = isAuthorizedExtensionRequestWithToken({
    authorization: req.headers.authorization,
    origin: req.headers.origin,
    secret,
    tokens: host.store().list()
  })
  if (!auth.ok) {
    // 不区分"密钥错误"与"来源非法"，避免给探测者额外信息
    host.logger.warn('拒绝未授权的接口调用（来源 ' + (req.headers.origin ?? '无') + '）')
    host.send(res, 401, { ok: false, code: 'unauthorized', error: 'Unauthorized' })
    return
  }
  if (auth.via === 'token' && auth.record) {
    // 记一次活跃时间（内部 60s 节流），设置页据此显示"最近使用"
    host.store().touch(auth.record.token)
  }

  // 鉴权通过才记版本：未经授权的请求不该影响"扩展已连接"的显示
  host.recordExtensionConnection(req)

  if (req.method !== 'GET' && req.method !== 'POST') {
    host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
    return
  }

  if (pathname === '/api/status') {
    if (req.method !== 'GET') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    host.send(res, 200, await buildStatusResponse(host))
    return
  }

  /**
   * GET /api/tasks：aria2 任务快照（受 tasks:read scope 保护）。
   *
   * 为什么加：1.4 里扩展要展示任务列表，只能拿 App 的 RPC 密钥直连 6800——
   * 这等于把"能删任意文件/改任意配置"的完整引擎凭据交给扩展。
   * 拆出只读端点后，配对得到的 token 只够读列表，拿不到引擎本身。
   */
  if (pathname === '/api/tasks') {
    if (req.method !== 'GET') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    if (!requireScope(host, auth, res, 'tasks:read')) return
    host.send(res, 200, await buildTasksSnapshot(host))
    return
  }

  /**
   * POST /api/task：对 aria2 任务执行 pause / resume / remove。
   * pause / resume 需要 tasks:control；remove（从队列移除，**不删**已下载文件）需要 tasks:delete——
   * 默认签发的 token 只含最小 scope，不含 tasks:delete，因此配对得到的凭据无法删除用户的队列条目。
   * 先校验参数再判 scope：参数错误（400）与权限不足（403）必须能区分，否则扩展只能看到笼统的 Forbidden。
   */
  if (pathname === '/api/task') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    let payload: unknown
    try {
      payload = await readJsonBody(req)
    } catch (error) {
      host.send(res, 400, { ok: false, code: 'bad_request', error: error instanceof Error ? error.message : 'Bad Request' })
      return
    }
    const action = (payload as { action?: unknown })?.action
    const gid = (payload as { gid?: unknown })?.gid
    if (typeof gid !== 'string' || !gid) {
      host.send(res, 400, { ok: false, code: 'invalid_gid', error: 'Invalid task gid' })
      return
    }
    if (action !== 'pause' && action !== 'resume' && action !== 'remove') {
      host.send(res, 400, { ok: false, code: 'invalid_action', error: 'Unsupported action' })
      return
    }
    // remove 单独要求 tasks:delete（默认 token 不签发）；pause / resume 仍归 tasks:control
    if (!requireScope(host, auth, res, action === 'remove' ? 'tasks:delete' : 'tasks:control')) return
    host.send(res, 200, await applyTaskAction(host, action, gid))
    return
  }

  /**
   * POST /api/unpair：扩展主动交还自己的凭据（弹窗「解除配对」走这里）。
   *
   * 为什么需要：token 存在扩展的 storage 里，用户在本机应用里点「撤销」能清掉服务端记录，
   * 但扩展侧仍会拿着一枚死 token 反复 401；反过来用户在扩展里点「解除配对」时，
   * 服务端记录也必须一起删掉，否则"已配对"的授权会一直留在磁盘上。
   * 只允许撤销**本次请求所用的那枚 token**，密钥路径不能借这个端点删别人的授权。
   */
  if (pathname === '/api/unpair') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    const record = auth.record
    if (auth.via !== 'token' || !record) {
      // 用密钥来的调用没有"自己的 token"可撤，明确告知而不是假装成功
      host.send(res, 200, { ok: true, revoked: false, code: 'not_a_token' })
      return
    }
    const revoked = host.store().revoke(record.token)
    host.logger.info('扩展主动解除配对（' + (record.extensionName || record.extensionId || 'unknown') + '）')
    host.apply()
    host.send(res, 200, { ok: true, revoked })
    return
  }

  if (pathname === '/api/resolve') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    if (!requireScope(host, auth, res, 'download:add')) return
    const body = await readBodyOrReject(host, req, res)
    if (!body) return
    if (!isAllowedDownloadUri(body.url)) {
      host.send(res, 400, { ok: false, code: 'invalid_url', error: 'Unsupported url' })
      return
    }
    host.send(res, 200, { ok: true, resolved: await resolveForUrl(body.url, body.fileName) })
    return
  }

  if (pathname === '/api/add') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    if (!requireScope(host, auth, res, 'download:add')) return
    const body = await readBodyOrReject(host, req, res)
    if (!body) return
    // requestId：扩展批量项的幂等键，超时重发 / 续传时由 add.ts 去重（见 buildAdd）
    const { status, payload } = await buildAdd(host, body.url, body.fileName, body.headers, body.requestId)
    host.send(res, status, payload)
    return
  }

  /**
   * POST /api/stream：把**整页链接**交给 App 的 yt-dlp 下载模式。
   * 用于 B 站这类音视频分离、直链带签名校验的站点（扩展自己拿不到可用的媒体地址）。
   * 需要 App 已安装 yt-dlp 与 ffmpeg，错误码由扩展负责翻译成人话。
   */
  if (pathname === '/api/stream') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    if (!requireScope(host, auth, res, 'stream:control')) return
    const body = await readBodyOrReject(host, req, res)
    if (!body) return
    if (!isAllowedDownloadUri(body.url)) {
      host.send(res, 400, { ok: false, code: 'invalid_url', error: 'Unsupported url' })
      return
    }
    await startStreamForUrl(host, res, body.url, body.title)
    return
  }

  /**
   * GET /api/stream-tasks：流媒体（yt-dlp）任务列表。
   *
   * 为什么需要它：yt-dlp 下载**不进 aria2 队列**，扩展的下载列表原本只拉 aria2 RPC 快照，
   * 于是「智能解析本页视频」发起的下载在扩展里完全看不到。这里把 App 侧的任务快照交给扩展，
   * 由扩展与 aria2 任务合并展示（扩展侧按 source 字段区分动作该发给谁）。
   */
  if (pathname === '/api/stream-tasks') {
    if (req.method !== 'GET') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    if (!requireScope(host, auth, res, 'stream:control')) return
    host.send(res, 200, { ok: true, tasks: listStreamTasks() })
    return
  }

  /**
   * POST /api/stream-task：对流媒体任务执行 pause / resume / remove。
   *
   * 与 /api/stream 一样按任务 id 操作（id 来自 /api/stream 的返回或 /api/stream-tasks）。
   * remove 的语义与 aria2 的 remove 对齐：只从列表移除 + 终止进程/清理临时目录，
   * **不删除**已下载完成的文件（删文件仍走 App 内的删除对话框）。
   */
  if (pathname === '/api/stream-task') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    if (!requireScope(host, auth, res, 'stream:control')) return
    let payload: unknown
    try {
      payload = await readJsonBody(req)
    } catch (error) {
      host.send(res, 400, { ok: false, code: 'bad_request', error: error instanceof Error ? error.message : 'Bad Request' })
      return
    }
    const action = (payload as { action?: unknown })?.action
    const id = (payload as { id?: unknown })?.id
    if (typeof id !== 'string' || !id) {
      host.send(res, 400, { ok: false, code: 'invalid_id', error: 'Invalid task id' })
      return
    }
    if (action !== 'pause' && action !== 'resume' && action !== 'remove') {
      host.send(res, 400, { ok: false, code: 'invalid_action', error: 'Unsupported action' })
      return
    }
    // remove 是删除操作：与 /api/task 的 remove 一样额外要求 tasks:delete
    // （默认配对令牌不含该 scope，需在配对时明确授予）
    if (action === 'remove' && !requireScope(host, auth, res, 'tasks:delete')) return
    host.send(res, 200, await applyStreamTaskAction(action, id))
    return
  }

  /**
   * POST /api/mcp：MCP（Model Context Protocol）端点。
   *
   * 让 AI 客户端（Claude Desktop / Cursor / Agent）直接用自然语言驱动下载。
   * 与其它端点共用 Bearer 鉴权；工具集只覆盖下载管理（添加/查询/暂停/恢复），
   * URL 仍走 isAllowedDownloadUri 白名单。协议子集见 utils/mcpCore。
   */
  if (pathname === '/api/mcp') {
    if (req.method !== 'POST') {
      host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
      return
    }
    // MCP 是 JSON-RPC 信封，没有 url 字段：不能走 readBodyOrReject（那是 resolve/add 的校验）
    let payload: unknown
    try {
      payload = await readJsonBody(req)
    } catch (error) {
      host.send(res, 400, { ok: false, code: 'bad_request', error: error instanceof Error ? error.message : 'Bad Request' })
      return
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      host.send(res, 200, mcpError(null, MCP_ERROR_CODES.invalidRequest, 'Payload must be a JSON object'))
      return
    }
    await handleMcpRequest(host, payload as Record<string, unknown>, res, auth)
    return
  }

  host.send(res, 404, { ok: false, code: 'not_found', error: 'Not Found' })
}

/** 读取并校验请求体：URL 必填，非法时直接回应 400 并返回 null */
async function readBodyOrReject(
  host: RouteHost,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<{ url: string; fileName: unknown; headers: unknown; title: unknown; requestId: unknown } | null> {
  let payload: unknown
  try {
    payload = await readJsonBody(req)
  } catch (error) {
    host.send(res, 400, { ok: false, code: 'bad_request', error: error instanceof Error ? error.message : 'Bad Request' })
    return null
  }
  const url = (payload as { url?: unknown })?.url
  if (typeof url !== 'string' || !url.trim()) {
    host.send(res, 400, { ok: false, code: 'invalid_url', error: 'Invalid url' })
    return null
  }
  return {
    url: url.trim(),
    fileName: (payload as { fileName?: unknown })?.fileName,
    headers: (payload as { headers?: unknown })?.headers,
    title: (payload as { title?: unknown })?.title,
    requestId: (payload as { requestId?: unknown })?.requestId
  }
}
