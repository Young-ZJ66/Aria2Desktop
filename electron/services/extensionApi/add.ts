/**
 * 「这个链接该存到哪、叫什么名字」的解析，以及代办任务的落地。
 *
 * 这是打通的核心价值——**分类规则以 App 为准**（用户自定义的子目录名、扩充的扩展名、
 * 自定义完整目录都生效），扩展不再需要自己维护一份内置规则。
 * 顺带把两件扩展做不了的事也办了：探测真实文件名（主进程发请求，不受扩展 host 权限限制）、
 * 重名判断（需要读文件系统）。
 *
 * 安全要点（两条都是实测过的注入面）：
 * - fileName 一律净化成纯文件名后才作为 aria2 的 `out` 下发，未净化时 `../` 能写到下载目录之外；
 * - 调用方传入的 headers 必须经 sanitizeRequestHeaders 白名单过滤后才下发。
 */
import type { ScopedLogger } from '../../utils/logger'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { probeDownloadFileName, resolveConflictingFileName } from '../../utils/downloadNameProbe'
import {
  isAllowedDownloadUri,
  isPlainFileName,
  sanitizeDownloadFileName,
  sanitizeRequestHeaders,
  type SanitizedRequestHeaders
} from '../../utils/extensionApiCore'
// 主进程产物是 CJS，运行时无法解析 @/ 别名，必须用相对路径引入 src/shared
import {
  CATEGORY_GENERAL,
  getCategoryTargetDirname,
  getFileExtension,
  getFileNameHintFromUri,
  resolveBaseDownloadDir,
  resolveCategory,
  resolveTargetDir
} from '../../../src/shared/fileCategories'
import { ADD_RPC_TIMEOUT_MS } from './timeouts'

/** 解析结果：目标目录、最终文件名、分类与重名信息 */
export interface ResolvedTarget {
  url: string
  fileName: string
  dir: string
  subdir: string | null
  category: string
  conflict: boolean
  /** 重名时给出的带序号新名字（无冲突为空串） */
  out: string
}

/** 只需要日志能力 */
export interface AddHost {
  logger: ScopedLogger
}

export async function resolveForUrl(url: string, fileNameHint: unknown): Promise<ResolvedTarget> {
  const settings = getSettingsFresh()
  const categories = settings?.category?.categories ?? []
  // 默认开启，与渲染层 settingsStore.categoryConfig 的口径保持一致
  const autoClassify = settings?.category?.autoClassify !== false
  const baseDir = resolveBaseDownloadDir(settings ?? undefined)

  // 文件名来源优先级：调用方给定（如浏览器解析出的下载名）> URL 末段 > 向服务器探测。
  // **三个来源一律净化**：这个值最终会作为 aria2 的 out 下发，未净化时
  // 调用方（持密钥的扩展）能借 `../` 把文件写到下载目录之外——见 sanitizeDownloadFileName。
  let fileName = sanitizeDownloadFileName(fileNameHint)
  if (!fileName) fileName = sanitizeDownloadFileName(getFileNameHintFromUri(url))
  // 探测是"本机向调用方给的地址发请求"，地址是否安全由 probeDownloadFileName 内部逐跳判定
  // （await resolveProbeAllowed：DNS 解析出全部地址后逐个校验，见 downloadNameProbe.ts）。
  // 这里刻意不再做一次同步预检：真正的门禁必须紧贴发请求的那一步，多解析一次 DNS
  // 既不能提高安全性（两次解析之间目标仍可变），又会让离线环境把"解析失败"变成行为差异。
  if (!getFileExtension(fileName)) {
    const probed = await probeDownloadFileName(url)
    if (probed) fileName = sanitizeDownloadFileName(probed)
  }

  const rule = autoClassify && fileName
    ? resolveCategory(fileName, categories)
    : resolveCategory('', categories)
  const dir = resolveTargetDir(baseDir, rule)
  const subdir = rule.id === CATEGORY_GENERAL ? null : getCategoryTargetDirname(rule.id, rule.dir)

  // 重名：目标已存在且非"上次中断可续传"时给出带序号的新名字
  let out = ''
  let conflict = false
  if (fileName && dir) {
    const resolved = resolveConflictingFileName(dir, fileName)
    conflict = resolved.conflict
    if (conflict) out = resolved.fileName
  }

  return { url, fileName, dir, subdir, category: rule.id, conflict, out }
}

/**
 * POST /api/add：由 App 事务化完成「解析 → 重名 → 建任务」，扩展只发一个 URL。
 *
 * 为什么不接受调用方传入 aria2 选项：`dir`（任意路径写入）、`on-download-complete`
 * （任意命令执行）等都属于注入面，接口只收 url / fileName / headers，其余选项一律由 App
 * 按用户设置生成——这同时让扩展建的任务**与 App 内新建的任务选项一致**
 * （连接数、分片大小、是否自动开始），修正了此前扩展直连 aria2 时这些设置不生效的问题。
 *
 * headers 是唯一例外，且**必须净化后才下发**（见 sanitizeRequestHeaders）：
 * 浏览器扩展能把当前页面的 Cookie/Referer 带过来，否则需要登录的站点（网盘、论坛附件）
 * 从浏览器发起必然 401/403——这是扩展与独立下载器体验差距最大的一处。
 */
export async function buildAdd(
  host: AddHost,
  url: string,
  fileNameHint: unknown,
  rawHeaders: unknown
): Promise<{ status: number; payload: Record<string, unknown> }> {
  if (!isAllowedDownloadUri(url)) {
    return { status: 400, payload: { ok: false, code: 'invalid_url', error: 'Unsupported url' } }
  }

  const settings = getSettingsFresh()
  const resolved = await resolveForUrl(url, fileNameHint)
  const headers: SanitizedRequestHeaders = sanitizeRequestHeaders(rawHeaders)

  const options: Record<string, unknown> = {}
  if (resolved.dir) options.dir = resolved.dir
  const out = resolved.out || resolved.fileName
  // 二次防线：out 必须是纯文件名。resolveForUrl 已净化过，这里再断言一次——
  // 双重保障的成本是零，而漏一次的后果是"能往下载目录之外写文件"（已实测）。
  if (out && isPlainFileName(out)) {
    options.out = out
  } else if (out) {
    host.logger.warn('丢弃不安全的 out 值，改由 aria2 按 URL 自行命名')
  }
  if (settings?.download?.maxConnectionPerServer) {
    options['max-connection-per-server'] = String(settings.download.maxConnectionPerServer)
  }
  if (settings?.download?.minSplitSize) options['min-split-size'] = settings.download.minSplitSize
  if (settings?.download?.autoStart === false) options.pause = 'true'

  // 请求头：aria2 的 `header` 是字符串数组，referer/user-agent 各有专用选项
  if (headers.header.length > 0) options.header = headers.header
  if (headers.userAgent) options['user-agent'] = headers.userAgent
  if (headers.referer) options.referer = headers.referer

  try {
    const gid = await callAria2Rpc({
      ...activeRpcOptions(settings),
      method: 'aria2.addUri',
      params: [[url], options],
      timeoutMs: ADD_RPC_TIMEOUT_MS
    })
    const where = `${resolved.category}${resolved.subdir ? `/${resolved.subdir}` : ''}${resolved.conflict ? '（重名已改名）' : ''}`
    // 只记录"带了几条头"，绝不记录头内容（Cookie 是凭据，落日志等于泄露）
    const headerNote = headers.header.length || headers.referer || headers.userAgent
      ? `，携带 ${headers.header.length} 条请求头${headers.referer ? ' + Referer' : ''}${headers.userAgent ? ' + UA' : ''}`
      : ''
    host.logger.info(`已代扩展创建任务 ${String(gid)}（${where}${headerNote}）`)
    return {
      status: 200,
      payload: {
        ok: true,
        gid,
        url,
        dir: resolved.dir,
        fileName: resolved.fileName,
        subdir: resolved.subdir,
        category: resolved.category,
        conflict: resolved.conflict,
        renamed: resolved.out
      }
    }
  } catch (error) {
    // RPC 失败（引擎未启动 / 密钥不匹配）如实回报，扩展侧按错误提示展示
    const message = error instanceof Error ? error.message : String(error)
    host.logger.warn(`代扩展创建任务失败: ${message}`)
    return { status: 502, payload: { ok: false, code: 'engine_unavailable', error: message } }
  }
}
