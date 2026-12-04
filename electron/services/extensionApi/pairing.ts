/**
 * POST /api/pair：一键配对。
 *
 * 面向"刚装好扩展、还没有密钥"的场景：扩展带上自己的 Origin 请求配对，
 * App 弹原生对话框，用户点「允许」后签发受限 token，扩展保存后即可使用——
 * 免去"到 App 设置里复制密钥再粘贴"的手工环节。
 *
 * 安全模型（三层）：
 * ① 仅本机（127.0.0.1）；② Origin 必须是 chrome-extension:// 或 moz-extension://（网页/curl 都触发不了）；
 * ③ 用户在 App 里手动确认——本地恶意进程能伪造 Origin，但伪造不出用户的点击。
 * 该端点不引入新的本地攻击面：能读文件的本机进程早已能从 aria2.conf 拿到明文密钥。
 *
 * 确认框会展示**净化后**的扩展名称 / ID / 来源 / 版本，以及本次实际签发的 scope 列表：
 * 请求体里的任意字符串先经 sanitizeExtensionName / normalizeExtensionVersionHeader 处理，
 * ID 由 extensionIdFromOrigin 从 Origin 解析（非 32 位 [a-p] 一律按"未知"展示），原始请求体不进对话框。
 * 确认框有三个按钮：「允许（不含删除）」「允许并可删除任务」「拒绝」；回车 / Esc 一律视为拒绝，
 * tasks:delete 只在用户明确选择时才签发。
 * 需要把可配对的扩展 ID 收紧到已知名单时，设置 ARIA2_EXTENSION_ALLOWED_IDS（逗号/空格分隔）。
 */
import type http from 'node:http'
import { dialog } from 'electron'
import type { ScopedLogger } from '../../utils/logger'
import { mainError } from '../../utils/mainErrorCopy'
import { runtimeMainLocale } from '../../utils/mainLocaleRuntime'
import { defaultExtensionName, extensionPairingCopy } from '../../utils/mainProcessCopy'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import type { ExtensionTokenStore } from '../../utils/extensionTokenStore'
import {
  createExtensionToken,
  DEFAULT_EXTENSION_TOKEN_SCOPES,
  extensionIdFromOrigin,
  isExtensionOrigin,
  normalizeTokenScopes,
  normalizeExtensionVersionHeader,
  sanitizeExtensionName,
  type ExtensionPairingInfo,
  type ExtensionTokenScope
} from '../../utils/extensionApiCore'
import { readJsonBody } from './body'

/** 配对需要宿主提供的能力：token 仓库、重载监听、以及用户确认链 */
export interface PairingHost {
  logger: ScopedLogger
  send(res: http.ServerResponse, status: number, payload: unknown): void
  store(): ExtensionTokenStore
  apply(): void
  deps: {
    confirmPairing(): Promise<boolean>
    confirmPairingWithInfo?(info: ExtensionPairingInfo): Promise<boolean>
  }
}

/**
 * 可选扩展 ID 白名单（中1）：只有设置了 ARIA2_EXTENSION_ALLOWED_IDS 才生效，
 * 未设置时保持"任意扩展来源都能请求配对"的历史行为，不破坏 unpacked 开发模式。
 * 名单内匹配不上时，ARIA2_EXTENSION_ALLOW_UNLISTED=1/true 可显式放行（仅开发期使用，日志会告警）。
 * 真正的兜底仍然是用户在弹窗里点"允许"——白名单只是把"误点允许"的影响面限制在已知扩展上。
 */
export function isExtensionIdAllowed(extensionId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const configured = (env.ARIA2_EXTENSION_ALLOWED_IDS ?? '').trim()
  if (!configured) return true
  const allowed = configured.split(/[\s,]+/).filter(Boolean)
  if (allowed.includes(extensionId)) return true
  const unlisted = (env.ARIA2_EXTENSION_ALLOW_UNLISTED ?? '').trim().toLowerCase()
  return unlisted === '1' || unlisted === 'true'
}

export async function handlePairingRequest(
  host: PairingHost,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  if (req.method !== 'POST') {
    host.send(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
    return
  }
  // 来源校验：Origin 必须是 chrome-extension:// 且 ID 段为 32 位 [a-p]。
  // 判定走 extensionApiCore 的纯函数（可单测），返回布尔——
  // 来源字符串到该函数为止，不进入任何弹窗、日志插值或响应体。
  if (!isExtensionOrigin(req.headers.origin)) {
    host.logger.warn('拒绝非法的配对请求（来源非浏览器扩展）')
    host.send(res, 403, { ok: false, code: 'pairing_forbidden', error: 'Forbidden' })
    return
  }

  const settings = getSettingsFresh()
  if (!settings?.aria2?.secret) {
    // RPC 未设密钥时扩展接口本身会拒绝所有请求（isAuthorizedExtensionRequest 要求非空密钥），
    // 过去这里返回 ok:true + secret:'' 会让扩展保存一个永远 401 的配置；直接明确失败并引导用户先设置密钥。
    host.send(res, 409, {
      ok: false,
      code: 'secret_required',
      error: mainError(runtimeMainLocale(), 'extension.secretRequired')
    })
    return
  }

  // 扩展自报的名称/版本只用于**展示**，一律先净化：
  // 名称来自请求体（可被任意字符串填充），绝不能原样进对话框或日志。
  let requestedName = ''
  try {
    const body = await readJsonBody(req)
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      requestedName = sanitizeExtensionName((body as { name?: unknown }).name)
    }
  } catch {
    // 配对请求体是可选的：解析失败按"未提供名称"处理，不影响配对本身
    requestedName = ''
  }
  const origin = req.headers.origin ?? ''
  // 头值类型是 string | string[] | undefined（重复头会变数组），版本号只认单值
  const versionHeader = req.headers['x-extension-version']
  const info: ExtensionPairingInfo = {
    name: requestedName || defaultExtensionName(runtimeMainLocale()),
    extensionId: extensionIdFromOrigin(origin),
    origin,
    version: normalizeExtensionVersionHeader(typeof versionHeader === 'string' ? versionHeader : undefined)
  }

  // 可选白名单（中1）：未配置 ARIA2_EXTENSION_ALLOWED_IDS 时 isExtensionIdAllowed 恒为 true。
  if (!isExtensionIdAllowed(info.extensionId)) {
    host.logger.warn('拒绝不在白名单内的扩展配对请求（' + (info.extensionId || 'unknown') + '）')
    host.send(res, 403, { ok: false, code: 'extension_not_allowed', error: 'Extension not allowed' })
    return
  }

  // 默认令牌只授予最小可用 scope（中1）：download:add / tasks:read / tasks:control / stream:control。
  // 队列移除（remove）需要 tasks:delete：确认框提供「允许并可删除任务」按钮，只有用户明确选择时才签发；
  // 弹窗按本次实际签发的列表展示能力，不做过度承诺。
  const scopes = [...DEFAULT_EXTENSION_TOKEN_SCOPES]

  let grant: PairingGrant = 'denied'
  try {
    // 确认链（D-06）：调用方注入的带信息确认框 → 服务内置的带信息对话框 → 旧的固定文案确认。
    // 之所以内置一份而不是要求 main.ts 注入：D-06 只改服务层就能落地，不必和正在改 main.ts 的分支冲突。
    if (host.deps.confirmPairingWithInfo) {
      grant = (await host.deps.confirmPairingWithInfo(info)) ? 'default' : 'denied'
    } else if (typeof dialog?.showMessageBox === 'function') {
      grant = await showPairingGrantDialog(info)
    } else {
      // 无 GUI 环境（自动化脚本/无 dialog 的宿主）兜底到旧回调
      grant = (await host.deps.confirmPairing()) ? 'default' : 'denied'
    }
  } catch (error) {
    // 对话框本身失败（宿主无 GUI、dialog 未就绪）时不能静默放行，回落到旧确认
    host.logger.warn('扩展配对确认框不可用，回落到旧确认流程:', error)
    try {
      grant = (await host.deps.confirmPairing()) ? 'default' : 'denied'
    } catch {
      grant = 'denied'
    }
  }
  if (grant === 'denied') {
    host.logger.warn('用户拒绝了浏览器扩展的配对请求')
    host.send(res, 403, { ok: false, code: 'pairing_denied', error: 'Denied by user' })
    return
  }

  // 签发受限 token：**不再把 RPC 密钥交给扩展**（D-06）。
  // 密钥能删任意文件、改任意配置；token 只能做 scope 里列出的事（默认四项），
  // 且可在设置页按扩展单独撤销，泄露面小得多。
  // 用户在确认框里选择了「允许并可删除任务」时，额外授予 tasks:delete（按规范顺序排列）。
  const grantedScopes = grant === 'with-delete' ? normalizeTokenScopes([...scopes, 'tasks:delete']) : scopes
  const token = createExtensionToken()
  host.store().add({
    token,
    scopes: grantedScopes,
    extensionId: info.extensionId,
    extensionName: info.name,
    origin: info.origin,
    createdAt: Date.now()
  })
  host.logger.info(
    '已允许浏览器扩展配对（' + info.name + ' / ' + (info.extensionId || 'unknown') + '）' + (grant === 'with-delete' ? '，含删除权限' : '')
  )

  // 刚签发的 token 可能让"原本没有凭据所以没监听"的接口具备监听条件
  host.apply()

  const fresh = getSettingsFresh()
  host.send(res, 200, {
    ok: true,
    token,
    scopes: grantedScopes,
    port: fresh?.aria2?.port ?? 6800,
    extensionId: info.extensionId
  })
}

/** scope 的用户可读说明：弹窗按实际签发的 scope 生成能力行，避免"能删任意任务"之类的过度承诺（中1） */
const SCOPE_LABELS: Record<'zh' | 'en', Record<ExtensionTokenScope, string>> = {
  zh: {
    'download:add': '添加下载任务',
    'tasks:read': '查看任务列表',
    'tasks:control': '暂停 / 恢复任务',
    'tasks:delete': '从队列移除任务',
    'stream:control': '发起流媒体下载'
  },
  en: {
    'download:add': 'add downloads',
    'tasks:read': 'list tasks',
    'tasks:control': 'pause / resume tasks',
    'tasks:delete': 'remove tasks from the queue',
    'stream:control': 'start media downloads'
  }
}

/** 把签发 scope 列表拼成一行"允许后可以做什么"，只列真实授予的能力 */
export function describeGrantedScopes(scopes: readonly ExtensionTokenScope[], locale: 'zh' | 'en'): string {
  const labels = SCOPE_LABELS[locale] ?? SCOPE_LABELS.zh
  const list = scopes.map((scope) => labels[scope]).filter((label) => Boolean(label))
  if (list.length === 0) return ''
  return locale === 'en'
    ? 'If allowed, the extension can: ' + list.join(', ') + '.'
    : '允许后该扩展可以：' + list.join('、') + '。'
}

/**
 * 配对确认框（D-06）：调用方未注入 confirmPairingWithInfo 时使用；三个按钮依次为
 * 「允许（不含删除）」「允许并可删除任务」「拒绝」，返回值见 PairingGrant。
 * 展示净化后的扩展名称/ID/来源/版本，以及本次实际签发的 scope 能力行，
 * 让用户能判断"是不是我刚装的那个扩展、它到底能做什么"。
 */
export type PairingGrant = 'denied' | 'default' | 'with-delete'

export async function showPairingGrantDialog(
  info: ExtensionPairingInfo,
  scopes: readonly ExtensionTokenScope[] = DEFAULT_EXTENSION_TOKEN_SCOPES
): Promise<PairingGrant> {
  const locale = runtimeMainLocale() === 'en' ? 'en' : 'zh'
  const copy = extensionPairingCopy(locale)
  const granted = describeGrantedScopes(scopes, locale)
  // 调用方已经把 tasks:delete 放进本次 scope 时，不再显示"额外授予"的说明
  const offersDelete = !scopes.includes('tasks:delete')
  const detail = [
    copy.labelName + '：' + info.name,
    copy.labelExtensionId + '：' + (info.extensionId || copy.unknown),
    copy.labelOrigin + '：' + info.origin,
    info.version ? copy.labelVersion + '：' + info.version : '',
    '',
    granted,
    offersDelete ? copy.deleteHint : '',
    copy.cannotDo
  ].filter((line) => line !== '').join('\n')
  const result = await dialog.showMessageBox({
    type: 'question',
    // 顺序有意把「不含删除」的允许放在最前：习惯了两按钮对话框、随手点最左侧按钮的用户不会误授删除权限。
    buttons: [copy.allow, copy.allowWithDelete, copy.deny],
    // 默认按钮与取消按钮都是"拒绝"：回车 / Esc 一律视为拒绝，放行必须是有意识的点击
    // （与 main.ts 的兜底对话框一致）。
    defaultId: 2,
    cancelId: 2,
    title: copy.title,
    message: copy.message,
    detail
  })
  if (result.response === 0) return 'default'
  if (result.response === 1) return 'with-delete'
  return 'denied'
}

/** 兼容只关心"是否允许"的调用方：选择任一「允许」按钮都算允许 */
export async function showPairingDialog(
  info: ExtensionPairingInfo,
  scopes: readonly ExtensionTokenScope[] = DEFAULT_EXTENSION_TOKEN_SCOPES
): Promise<boolean> {
  return (await showPairingGrantDialog(info, scopes)) !== 'denied'
}
