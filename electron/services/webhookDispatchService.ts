/**
 * Webhook 投递服务（v1.3.7）
 *
 * 完成规则的 webhook 动作不再在 completionRuleService 里内联 fetch，而是统一入队到这里：
 * 15 秒 ticker + 指数退避重试，超过 maxRetries 的条目留在队列里等人工重试/清空
 * （设置页「Webhook 队列」面板经 IPC 读写）。
 *
 * 设计要点：
 * - 队列持久化在 store 顶层键 webhookQueue（契约见 src/shared/webhookQueue.ts），上限 200；
 *   超限时先淘汰最旧 failed，仍超限再淘汰最旧 pending（在途 delivering 不动）。
 * - secret 存在时按固定契约签名：X-Aria2-Timestamp（epoch 毫秒）+ X-Aria2-Signature（sha256=hex），
 *   签的是 `${timestamp}.${body}`；GET 无 body 时 body 部分为空串。
 * - 载荷随条目落盘（契约里的 payload 字段）：重试时 aria2 可能已清掉任务，队列必须能独立重放；
 *   secret 不落盘（密钥写进 store 的明文 JSON 等于泄露），只在内存缓存，进程重启后
 *   按 url + method 从当前设置反查（见 resolveSecret）。
 * - 投递目标是配置里填的任意地址，必须当不可信输入处理（SSRF）：投递前把域名解析出的
 *   全部 A/AAAA 逐个判私网/回环（resolveProbeAllowed），请求固定 redirect:'manual'，
 *   3xx 一律记失败不跟随——否则公网地址可以 302 到 127.0.0.1 或云元数据接口。
 */
import { createHmac, randomUUID } from 'crypto'
import { BrowserWindow } from 'electron'
import { mainError } from '../utils/mainErrorCopy'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import Store from 'electron-store'
import { registerSecureHandler } from '../utils/ipcSecurity'
import { resolveProbeAllowed } from '../utils/extensionApiCore'
import type { ProbeLookup } from '../utils/extensionApiCore'
import { getSettingsFresh } from '../utils/settingsAccessor'
import { createLogger } from '../utils/logger'
// 注意：主进程产物是 CJS，运行时无法解析 @/ 别名，必须用相对路径引入 src/shared
import type { WebhookQueueEntry } from '../../src/shared/webhookQueue'
import type { CompletionRuleAction } from '../../src/shared/appSettings'
import type { StoreData } from '../types/store'

// 本文件日志文案自带 [Webhook] 前缀（与 rssSubscriptionService 一致），故 scope 传空避免前缀重复
const logger = createLogger('')

/** ticker 步长：15 秒一跳，扫到期（nextAttemptAt ≤ now）的 pending 条目 */
const TICKER_INTERVAL_MS = 15_000

/** 队列容量上限（条）：超出按「最旧 failed → 最旧 pending」淘汰 */
const MAX_QUEUE_SIZE = 200

/** 单轮投递并发上限：同时最多 3 个请求在飞 */
const MAX_CONCURRENCY = 3

/** 单次请求超时（与改造前内联 fetch 的 10 秒保持一致） */
const FETCH_TIMEOUT_MS = 10_000

/** 指数退避上限：6 小时（秒） */
const MAX_BACKOFF_SECONDS = 21_600

/** maxRetries 默认值（不含首次投递）与允许区间 */
const DEFAULT_MAX_RETRIES = 4
const MIN_MAX_RETRIES = 0
const MAX_MAX_RETRIES = 10

/** 退避基准秒数默认值与允许区间 */
const DEFAULT_RETRY_DELAY_SECONDS = 60
const MIN_RETRY_DELAY_SECONDS = 5
const MAX_RETRY_DELAY_SECONDS = 3600

/** 启动时把遗留 delivering 复位为 pending 后的延迟（毫秒）：给上次进程的在途请求留点余量 */
const RESUME_DELAY_MS = 5_000

/** 完成规则 webhook 动作（secret/maxRetries/retryDelaySeconds 是 v1.3.7 新增的可选字段） */
type WebhookAction = Extract<CompletionRuleAction, { type: 'webhook' }>

/** Webhook 载荷：由 completionRuleService 构造，队列原样投递（GET 时不发送） */
export interface WebhookPayload {
  event: string
  gid: string
  status: string
  name: string
  files: string[]
  dir: string
  timestamp: string
}

/** 'webhook-queue-retry' 的返回载荷 */
export interface WebhookQueueRetryResult {
  success: boolean
  error?: string
}

/** 'webhook-queue-clear' 的返回载荷 */
export interface WebhookQueueClearResult {
  success: boolean
  cleared: number
}

/** 数值钳制（NaN/Infinity 一律回落到下界，避免坏配置写成"永不重试"或"永不退避"） */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/**
 * 第 attempts 次失败后的退避时长（毫秒）：min(base * 2^(attempts-1), 21600) 秒。
 *
 * attempts 从 1 开始（首次投递失败后为 1 → 等 base 秒）。纯函数，便于单测穷举。
 */
export function computeBackoffMs(baseDelaySeconds: number, attempts: number): number {
  const base = Number.isFinite(baseDelaySeconds) && baseDelaySeconds > 0 ? baseDelaySeconds : MIN_RETRY_DELAY_SECONDS
  const step = Number.isFinite(attempts) && attempts > 1 ? Math.floor(attempts) : 1
  const seconds = Math.min(base * Math.pow(2, step - 1), MAX_BACKOFF_SECONDS)
  return seconds * 1000
}

/**
 * 构造签名头（纯函数，便于单测用固定向量断言）。
 *
 * hex = HMAC-SHA256(secret, `${timestamp}.${body}`)，body 是实际发送的精确 JSON 字符串；
 * GET 无 body 时传空串（即签 `${timestamp}.`）。接收方用同样的时间戳与原文校验。
 */
export function buildSignatureHeaders(secret: string, timestamp: number, body: string): Record<string, string> {
  const ts = String(timestamp)
  const signature = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')
  return {
    'X-Aria2-Timestamp': ts,
    'X-Aria2-Signature': `sha256=${signature}`
  }
}

/**
 * 是否为重定向响应。
 *
 * redirect:'manual' 下浏览器/undici 有两种形态：正常返回的 3xx（status 300-399），
 * 以及不透明重定向（type='opaqueredirect'、status 0）。两种都不能当成功处理。
 */
function isRedirectResponse(response: Response): boolean {
  const type = (response as unknown as { type?: string }).type
  if (type === 'opaqueredirect') return true
  return response.status >= 300 && response.status < 400
}

/**
 * Webhook 投递队列服务。
 *
 * 单例由 main.ts 经 initWebhookDispatchService(store) 创建并接线；
 * completionRuleService 的 webhook 动作经 getWebhookDispatchService() 入队。
 */
export class WebhookDispatchService {
  private store: Store<StoreData>
  private fetcher: typeof fetch
  /** 域名解析器：默认走 dns.promises.lookup；单测注入固定结果，避免碰真实 DNS */
  private lookup?: ProbeLookup
  private timer: NodeJS.Timeout | null = null
  /** 进行中的一轮调度（ticker 与 kick 重叠时复用它，不并发跑第二轮） */
  private activeRound: Promise<void> | null = null
  /** 调度进行中又被 kick 过：本轮结束后补跑一轮，保证首投不被 15 秒 ticker 拖住 */
  private kickPending = false
  /** 条目 id → 签名密钥（不落盘：密钥写进 store 的明文 JSON 等于泄露） */
  private secrets = new Map<string, string>()
  /**
   * 供 ipcSecurity 工厂使用的窗口取值器。
   *
   * 由 main.ts 注入 `() => windowController.getMainWindow()`，与其它控制器同一口径。
   * 不能取 `BrowserWindow.getAllWindows()[0]`：那是"碰巧第一个窗口"，
   * 一旦将来出现第二个窗口（无头模式的隐藏窗口、更新提示窗等），
   * 来源校验就会把非主窗口当作可信来源。未注入时退回旧行为仅用于单测。
   */
  private windowRef: () => BrowserWindow | null

  /**
   * @param lookup 域名解析器（只给单测注入用；不传则走真实 DNS，见 resolveProbeAllowed）
   */
  constructor(
    store: Store<StoreData>,
    fetcher: typeof fetch = globalThis.fetch,
    getMainWindow?: () => BrowserWindow | null,
    lookup?: ProbeLookup
  ) {
    this.store = store
    this.fetcher = fetcher
    this.lookup = lookup
    this.windowRef = getMainWindow ?? (() => BrowserWindow.getAllWindows()[0] ?? null)
  }

  /**
   * 启动：先把上次进程中断留下的 delivering 复位为 pending（那些请求永远不会回来），
   * 再挂 15 秒 ticker 并立刻补一跳。
   */
  initialize(): void {
    if (this.timer) return
    const list = this.readQueue()
    const resumeAt = Date.now() + RESUME_DELAY_MS
    let resumed = 0
    for (const entry of list) {
      if (entry.status !== 'delivering') continue
      entry.status = 'pending'
      entry.nextAttemptAt = resumeAt
      resumed += 1
    }
    if (resumed > 0) {
      this.writeQueue(list)
      logger.warn(`[Webhook] 检测到 ${resumed} 条中断的投递，已复位为待投递（${RESUME_DELAY_MS / 1000} 秒后重试）`)
    }
    this.timer = setInterval(() => this.kick(), TICKER_INTERVAL_MS)
    // 纯补投任务，不该阻止进程退出
    this.timer.unref()
    this.kick()
  }

  /** 清理定时器（应用退出时调用） */
  shutdown(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 入队并异步触发一轮投递（不阻塞调用方：完成规则的执行链不该等网络）。
   *
   * 入队参数在这里固化：maxRetries 钳到 0-10，退避基准钳到 5-3600 秒，
   * 后续重试只用条目里的值，不受用户中途改配置影响。
   */
  enqueue(action: WebhookAction, payload: WebhookPayload): WebhookQueueEntry {
    const now = Date.now()
    const entry: WebhookQueueEntry = {
      id: randomUUID(),
      url: action.url,
      method: action.method === 'GET' ? 'GET' : 'POST',
      event: payload.event,
      gid: payload.gid,
      attempts: 0,
      maxRetries: clamp(action.maxRetries ?? DEFAULT_MAX_RETRIES, MIN_MAX_RETRIES, MAX_MAX_RETRIES),
      baseDelaySeconds: clamp(
        action.retryDelaySeconds ?? DEFAULT_RETRY_DELAY_SECONDS,
        MIN_RETRY_DELAY_SECONDS,
        MAX_RETRY_DELAY_SECONDS
      ),
      nextAttemptAt: now,
      lastError: '',
      status: 'pending',
      createdAt: now,
      // 载荷随条目落盘：重试时任务状态与文件列表可能已被 aria2 清理，队列要能独立重放
      payload: { ...payload }
    }
    if (action.secret) this.secrets.set(entry.id, action.secret)
    const list = this.readQueue()
    list.push(entry)
    this.writeQueue(this.trimToCapacity(list))
    logger.info(`[Webhook] 入队: ${entry.method} ${entry.url} (gid=${entry.gid}, maxRetries=${entry.maxRetries})`)
    this.kick()
    return entry
  }

  /** 队列快照（新→旧，供设置页展示） */
  listEntries(): WebhookQueueEntry[] {
    return [...this.readQueue()].reverse()
  }

  /** 手动重试一条失败条目：状态/计数复位后立刻投递 */
  retryEntry(id: string): WebhookQueueRetryResult {
    const list = this.readQueue()
    const entry = list.find(item => item.id === id)
    if (!entry) return { success: false, error: mainError(runtimeMainLocale(), 'webhook.entryMissing') }
    entry.status = 'pending'
    entry.attempts = 0
    entry.nextAttemptAt = Date.now()
    this.writeQueue(list)
    logger.info(`[Webhook] 手动重试: ${entry.url} (gid=${entry.gid})`)
    this.kick()
    return { success: true }
  }

  /** 清空队列，返回清掉的条数 */
  clearQueue(): number {
    const cleared = this.readQueue().length
    this.writeQueue([])
    this.secrets.clear()
    if (cleared > 0) logger.info(`[Webhook] 队列已清空，共 ${cleared} 条`)
    return cleared
  }

  /** 等当前（及随后补跑的）调度轮次结束：shutdown 前的收尾与单测都用它 */
  async waitForIdle(): Promise<void> {
    while (this.activeRound) await this.activeRound
  }

  /** 注册设置页「Webhook 队列」面板用的三个通道（通道名与 preload 已定稿的一致） */
  registerIpcHandlers(): void {
    registerSecureHandler('webhook-queue-list', () => ({ entries: this.listEntries() }), {
      getMainWindow: this.windowRef
    })

    registerSecureHandler('webhook-queue-retry', (event, id: string) => this.retryEntry(id), {
      getMainWindow: this.windowRef
    })

    registerSecureHandler('webhook-queue-clear', (): WebhookQueueClearResult => ({ success: true, cleared: this.clearQueue() }), {
      getMainWindow: this.windowRef
    })
  }

  /** 异步触发一轮投递（enqueue/retry/initialize 都调它） */
  private kick(): void {
    if (this.activeRound) {
      this.kickPending = true
      return
    }
    const round = this.runRound()
    this.activeRound = round
    void round.then(() => {
      if (this.activeRound === round) this.activeRound = null
      if (this.kickPending) {
        this.kickPending = false
        this.kick()
      }
    })
  }

  /**
   * 一轮调度：取出所有到期 pending，按并发上限 3 分批投递完。
   *
   * 分批而不是只取前 3 条：一次到期 6 条时，剩下的 3 条不该再等 15 秒。
   */
  private async runRound(): Promise<void> {
    try {
      const now = Date.now()
      const due = this.readQueue().filter(entry => entry.status === 'pending' && entry.nextAttemptAt <= now)
      for (let index = 0; index < due.length; index += MAX_CONCURRENCY) {
        const batch = due.slice(index, index + MAX_CONCURRENCY)
        await Promise.all(batch.map(entry => this.deliver(entry.id)))
      }
    } catch (error) {
      // 兜底：单条投递的异常在 deliver 内已收敛，这里只防调度层意外把 ticker 打死
      logger.warn('[Webhook] 投递轮次异常', error)
    }
  }

  /** 投递单条（失败在这里收敛成条目状态，绝不抛出） */
  private async deliver(id: string): Promise<void> {
    // 重新读一次：调度用的快照可能已被 retry/clear/淘汰改动
    const entry = this.readQueue().find(item => item.id === id)
    if (!entry || entry.status !== 'pending') return
    // SSRF 防线第一道：地址校验。webhook 地址来自完成规则配置，可以指向任意地址
    // （云主机的 169.254.169.254 元数据接口、内网管理后台）。口径与扩展 API 的探测一致——
    // 放行公网与局域网（用户常常自建接收服务），拒绝回环/链路本地/CGNAT。
    // 字面量 IP 同步判掉；域名必须解析出全部 A/AAAA 再逐个判，否则「域名 → 127.0.0.1」
    // 就能绕过。解析失败按拒绝处理（解析不了也连不上，且失败开放会给 DNS rebinding 留口子）。
    // 这类地址重试一万次也不会成功，直接转 failed 等用户改配置。
    const targetAllowed = await resolveProbeAllowed(entry.url, this.lookup)
    if (!targetAllowed) {
      this.failEntry(id, '目标地址属于私网/回环或无法解析，已阻止投递')
      return
    }
    // 先置 delivering 并落盘：进程若此刻被杀，重启后 initialize() 会把它复位重投
    this.patchEntry(id, { status: 'delivering' })

    const payload = (entry.payload as unknown as WebhookPayload | undefined) ?? this.reconstructPayload(entry)
    const body = entry.method === 'GET' ? '' : JSON.stringify(payload)
    // 密钥取不到时不能猜：以前这里把反查异常吞成空串，等于静默降级成「无签名投递」，
    // 接收方若只校验签名就会把伪造请求当成合法通知。宁可让本条转 failed 等人工重试。
    let secret = this.secrets.get(id) ?? ''
    if (!this.secrets.has(id)) {
      try {
        secret = this.resolveSecret(entry)
      } catch (error) {
        logger.warn('[Webhook] 反查签名密钥失败，已阻止本条投递', error)
        this.failEntry(id, '签名密钥反查失败，已阻止无签名投递')
        return
      }
    }
    const headers: Record<string, string> = {}
    if (entry.method !== 'GET') headers['Content-Type'] = 'application/json'
    if (secret) {
      // 时间戳与签名必须成对生成：签名覆盖的就是这个时间戳
      Object.assign(headers, buildSignatureHeaders(secret, Date.now(), body))
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let failure = ''
    try {
      const response = await this.fetcher(entry.url, {
        method: entry.method,
        headers,
        body: entry.method === 'GET' ? undefined : body,
        signal: controller.signal,
        // SSRF 防线第二道：绝不自动跟随重定向。否则配置里的公网地址可以 302 到
        // http://127.0.0.1/ 或云元数据接口，把上面的地址校验整个绕过去。
        redirect: 'manual'
      })
      if (isRedirectResponse(response)) {
        // 3xx 一律按失败处理且不重试：重试只会再拿一次同样的 Location，白跑退避
        this.failEntry(id, `HTTP ${response.status || '3xx'} 重定向被拒绝（不跟随跳转）`)
        return
      }
      if (response.ok) {
        this.removeEntry(id)
        return
      }
      failure = `HTTP ${response.status}`
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    } finally {
      clearTimeout(timer)
    }
    this.recordFailure(id, failure)
  }

  /** 记录一次失败：推进计数与下次投递时间，超过 maxRetries 转 failed 等人工处理 */
  private recordFailure(id: string, message: string): void {
    const list = this.readQueue()
    const entry = list.find(item => item.id === id)
    if (!entry) return
    const now = Date.now()
    entry.attempts += 1
    entry.lastAttemptAt = now
    entry.lastError = message
    if (entry.attempts > entry.maxRetries) {
      entry.status = 'failed'
      entry.nextAttemptAt = now
      logger.warn(`[Webhook] 投递失败已达上限，转入失败队列: ${entry.url} (gid=${entry.gid}, attempts=${entry.attempts})`)
    } else {
      entry.status = 'pending'
      entry.nextAttemptAt = now + computeBackoffMs(entry.baseDelaySeconds, entry.attempts)
      logger.warn(`[Webhook] 投递失败，${computeBackoffMs(entry.baseDelaySeconds, entry.attempts) / 1000} 秒后重试: ${entry.url} (${message})`)
    }
    this.writeQueue(list)
  }

  /**
   * 永久失败（不再重试）：用于配置层面就注定失败的条目（私网/回环地址）。
   *
   * 与 recordFailure 的区别：后者推进 attempts 并排下一次重试，这类条目怎么重试
   * 都只会撞同一堵墙，留在 pending 里会让 ticker 每 15 秒白跑一轮。
   */
  private failEntry(id: string, message: string): void {
    const list = this.readQueue()
    const entry = list.find(item => item.id === id)
    if (!entry) return
    entry.status = 'failed'
    entry.lastAttemptAt = Date.now()
    entry.lastError = message
    this.writeQueue(list)
    logger.warn(`[Webhook] 投递被拒绝（${message}）: ${entry.url} (gid=${entry.gid})`)
  }

  /** 投递成功：移出队列并落盘，顺手丢掉内存里的载荷与密钥 */
  private removeEntry(id: string): void {
    const list = this.readQueue()
    const index = list.findIndex(item => item.id === id)
    if (index < 0) return
    list.splice(index, 1)
    this.writeQueue(list)
    this.secrets.delete(id)
  }

  /** 容量裁剪：先淘汰最旧 failed，仍超限再淘汰最旧 pending；在途 delivering 不动 */
  private trimToCapacity(list: WebhookQueueEntry[]): WebhookQueueEntry[] {
    while (list.length > MAX_QUEUE_SIZE) {
      const victim = this.pickOldest(list, 'failed') ?? this.pickOldest(list, 'pending')
      if (!victim) {
        // 全在投递中：宁可短暂超限，也不丢在途条目（它们马上就出结果）
        logger.warn(`[Webhook] 队列超出上限 ${MAX_QUEUE_SIZE} 条，但无 failed/pending 可淘汰`)
        break
      }
      list.splice(list.indexOf(victim), 1)
      this.secrets.delete(victim.id)
      logger.warn(`[Webhook] 队列已满，淘汰最旧 ${victim.status} 条目: ${victim.url} (gid=${victim.gid})`)
    }
    return list
  }

  /** 取指定状态里 createdAt 最早的条目 */
  private pickOldest(list: WebhookQueueEntry[], status: WebhookQueueEntry['status']): WebhookQueueEntry | undefined {
    let oldest: WebhookQueueEntry | undefined
    for (const entry of list) {
      if (entry.status !== status) continue
      if (!oldest || entry.createdAt < oldest.createdAt) oldest = entry
    }
    return oldest
  }

  /**
   * 反查签名密钥：队列条目契约里没有 secret 字段（密钥不该随队列落盘），
   * 正常路径用入队时缓存在内存里的值；进程重启后内存已空，则按 url + method
   * 到当前设置里的 webhook 动作中找回同一把密钥，保证续投的签名仍然有效。
   *
   * 读设置失败（store 未绑定等）直接抛给调用方，由 deliver 把本条转 failed：
   * 不能退回「无签名投递」——那等于把一条本该带签名的通知降级成可伪造的明文请求。
   */
  private resolveSecret(entry: WebhookQueueEntry): string {
    for (const rule of getSettingsFresh().completionRules || []) {
      for (const action of rule.actions || []) {
        if (action.type !== 'webhook') continue
        if (action.url !== entry.url) continue
        if ((action.method === 'GET' ? 'GET' : 'POST') !== entry.method) continue
        if (action.secret) return action.secret
      }
    }
    return ''
  }

  /**
   * 兜底载荷：只给没有 payload 字段的历史条目用（旧版本写入或测试构造）。
   * 正常入队的条目都带完整 payload，不会走到这里。
   */
  private reconstructPayload(entry: WebhookQueueEntry): WebhookPayload {
    return {
      event: entry.event,
      gid: entry.gid,
      status: entry.event === 'download.complete' ? 'complete' : 'error',
      name: '',
      files: [],
      dir: '',
      timestamp: new Date(entry.createdAt).toISOString()
    }
  }

  /** 读队列（旧 store 文件没有该键 → 空数组） */
  private readQueue(): WebhookQueueEntry[] {
    return (this.store.get('webhookQueue') as WebhookQueueEntry[] | undefined) ?? []
  }

  /** 覆写队列（每次状态变更立即整体落盘：上限 200 条，写入成本可忽略） */
  private writeQueue(list: WebhookQueueEntry[]): void {
    this.store.set('webhookQueue', list)
  }

  /** 只更新单条目的部分字段 */
  private patchEntry(id: string, patch: Partial<WebhookQueueEntry>): void {
    const list = this.readQueue()
    const index = list.findIndex(item => item.id === id)
    if (index < 0) return
    list[index] = { ...list[index], ...patch }
    this.writeQueue(list)
  }
}

/**
 * 模块级单例（main.ts 在 store 就绪后调用一次）。
 *
 * completionRuleService 里的 webhook 动作没有实例注入点（applyCompletionRules 是模块级函数，
 * 由 IpcController 调用），因此走这个单例访问器，避免把服务实例穿过整条调用链。
 */
let service: WebhookDispatchService | null = null

/** 创建（或复用）单例：main.ts 在 store 创建之后、任何完成规则触发之前调用 */
export function initWebhookDispatchService(
  store: Store<StoreData>,
  fetcher: typeof fetch = globalThis.fetch,
  getMainWindow?: () => BrowserWindow | null,
  lookup?: ProbeLookup
): WebhookDispatchService {
  if (!service) service = new WebhookDispatchService(store, fetcher, getMainWindow, lookup)
  return service
}

/** 取单例；未初始化时返回 null（调用方需自行兜底） */
export function getWebhookDispatchService(): WebhookDispatchService | null {
  return service
}
