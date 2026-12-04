/**
 * Headless Web 控制台
 *
 * 在浏览器/手机上访问下载任务、队列、统计与操作审计。默认只监听 127.0.0.1，
 * 必须携带 Bearer 令牌；配置 allowedIps 后会监听 0.0.0.0，并按 IP/CIDR 白名单过滤。
 * 不引入前端构建依赖，页面为内嵌单文件，离线可用；同时提供 PWA 资源与 OpenAPI 文档。
 *
 * 鉴权模型：主令牌（webConsole.token）等价 admin；webConsole.tokens 里的条目按各自
 * scopes 授权（tasks:read / tasks:write / tasks:control / audit:read / admin）。
 * 鉴权与路由权限映射见 utils/webConsoleAuth（纯函数，可穷举测试）。
 *
 * 模块划分（本文件只保留生命周期、监听与 TLS，其余按关注点下沉到 ./http/）：
 * - http/webConsoleRoutes：路由分发与鉴权顺序（handle 的实现）；
 * - http/webConsoleSession：令牌→会话 Cookie、退出、一次性配对码；
 * - http/webConsoleSse：/api/events 长连接、节拍、令牌复检；
 * - http/webConsoleAudit：审计日志环形保留与防抖落盘；
 * - http/webConsoleMetrics：/api/status、/api/queue 与 SSE 帧共用的只读视图；
 * - http/webConsoleStatic：登录页、PWA 资源与 OpenAPI 文档；
 * - http/webConsoleNet：时间文案与 IP/CIDR 白名单匹配。
 *
 * 注意：模块直接按结构操作本实例的状态字段（auditLog / sseClients / token 等），
 * 而不是另建状态对象——单测会直接读写这些实例字段，换成独立状态对象会悄悄改变行为。
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import * as path from 'node:path'
import { getSettingsFresh, saveSettings } from '../utils/settingsAccessor'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import { webConsoleTlsError } from '../utils/mainProcessCopy'
import { createSessionSecret, isWeakConsoleToken } from '../utils/webConsoleAuth'
import type { WebConsoleSettings } from '../../src/shared/appSettings'
import logger from 'electron-log'
import { flushAuditLog, loadAuditLog, recordAudit, type AuditHost } from './http/webConsoleAudit'
import { buildQueueSnapshot, buildStatusSnapshot } from './http/webConsoleMetrics'
import { handleConsoleRequest, type RateLimitRoute, type RouteHost } from './http/webConsoleRoutes'
import { attachSseStream, closeSseStreams, closeSseStreamsBySession, pushSseStatusFrame, recheckSseAuth, type SseHost } from './http/webConsoleSse'
import {
  clearPairingCodeValue,
  createPairingCodeValue,
  handleConsoleSession,
  isPairingCodeActive,
  isSessionActive,
  presentedCredential,
  touchTokenLastUsed,
  type PresentedCredential,
  type SessionHost
} from './http/webConsoleSession'
import { servePublicAsset, type StaticHost } from './http/webConsoleStatic'
import { hostHeaderHostname, isLoopbackAddress, isLoopbackHostname, parseAllowedIps } from './http/webConsoleNet'
import { LoginLimiter, TokenBucketLimiter } from './http/webConsoleRateLimit'
import type { AuditEntry, SseClientMeta, WebConsoleSessionRecord } from './http/webConsoleTypes'

/** 请求体上限：1 MiB。超过即 413 拒绝，避免单个请求把主进程内存撑爆 */
const MAX_BODY = 1024 * 1024

/**
 * 证书/私钥文件的指纹（mtime + 大小）：写进监听签名，同路径下续期换了文件也会触发重启换上新证书。
 */
function fileFingerprint(file: string): string {
  if (!file) return ''
  try {
    const stat = fs.statSync(file)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    // 文件暂时读不到：签名按「缺失」记，随后的重启路径会给出明确错误
    return 'missing'
  }
}

export class WebConsoleServer {
  private server: http.Server | null = null
  private auditLog: AuditEntry[] = []
  private lastError = ''
  private actualPort = 0
  private token = ''
  private bindHost = '127.0.0.1'
  /** 当前是否以 HTTPS 监听（决定 getStatus 返回的 URL 协议） */
  private tlsEnabled = false
  /** 上次为各令牌写 lastUsedAt 的时间（节流用） */
  private lastUsedWrites = new Map<string, number>()
  /** /api/events 的订阅者（SSE 长连接）→ 建连时的令牌、来源 IP 与会话 id，用于定期复检撤销 */
  private sseClients = new Map<http.ServerResponse, SseClientMeta>()
  private sseTimer: ReturnType<typeof setInterval> | null = null
  private sseLastBeat = 0
  /** 上次复检 SSE 令牌的时间（节流用） */
  private sseLastAuthCheck = 0
  /** 上一帧推送内容，用于抑制无变化的重发 */
  private sseLastPayload = ''
  /** 审计日志是否已尝试从磁盘载入 */
  private auditLoaded = false
  /** 审计落盘防抖定时器 */
  private auditFlushTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * 会话 Cookie 的签名密钥（D-14）。
   *
   * 进程内随机生成、不落盘：重启后旧 Cookie 全部失效，用户重新登录一次即可；
   * 换来的是浏览器侧永远拿不到令牌原文，localStorage 里也不再有可偷的凭据。
   */
  private readonly sessionSecret: Buffer = createSessionSecret()
  /** 服务端会话表：Cookie 只存签名 sessionId，多设备登录互不顶掉 */
  private sessions = new Map<string, WebConsoleSessionRecord>()
  /** 登录失败限流：按 IP 滑动窗口 + 指数退避锁定 */
  private loginLimiter = new LoginLimiter()
  /** 只读接口令牌桶：按 token + IP 计 */
  private rateBuckets = new TokenBucketLimiter()
  /** /api/status 短 TTL 快照缓存，合并并发请求，避免每次打开页面都压 aria2 */
  private statusCache: { payload: Record<string, unknown>; expiresAt: number } | null = null
  private statusInflight: Promise<Record<string, unknown>> | null = null
  /** 是否信任反向代理的 X-Forwarded-Proto（决定 Cookie 是否加 Secure） */
  private trustProxy = false
  /** 首次配对一次性码（D-14）：设置页生成，5 分钟有效、用后即焚、输错 5 次作废 */
  private pairingCode = ''
  private pairingExpiresAt = 0
  private pairingFailures = 0
  /**
   * apply() 的串行队列。
   *
   * 设置页保存时会同时触发两条重启路径：主进程 store.onDidChange('settings.webConsole')
   * 的监听，以及渲染层显式调用的 web-console-restart IPC；令牌为空时 apply() 自己还会
   * 写回自动生成的令牌，再触发一次监听。这些路径并发跑 apply() 时都会先 stop() 再
   * listen，交错执行会让后一次 listen 撞上 EADDRINUSE，并把 this.server 清空——真正
   * 在监听的服务器失去引用，页面上显示「已停止」，端口却仍在服务，用户关也关不掉。
   * 排队执行保证任意时刻只有一次 apply() 在跑。
   */
  private applyChain: Promise<unknown> = Promise.resolve()
  /**
   * 当前监听实例对应的「监听签名」（端口 / 白名单 / TLS 路径与文件指纹，见 applyOnce）。
   *
   * 设置页任何一次保存都会触发 store 监听再调一次 apply()，其中绝大多数只动了令牌或令牌元数据
   * （细粒度令牌的 lastUsedAt 每用一次就写回一次）。签名没变就只热生效令牌与 trustProxy，
   * 不重启监听——重启会清空服务端会话表与 SSE 长连接，浏览器端每分钟被踢下线一次。
   */
  private listenSignature = ''

  /** 启动/重启（设置变更时调用；未启用则停止）。并发调用会排队，避免抢同一端口。 */
  async apply(): Promise<{ running: boolean; port: number; token: string; error?: string }> {
    const run = this.applyChain.then(
      () => this.applyOnce(),
      () => this.applyOnce()
    )
    this.applyChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async applyOnce(): Promise<{ running: boolean; port: number; token: string; error?: string }> {
    // 先读配置、校验，再决定是否停服：配置没变（见下方热生效）时不动正在监听的实例
    const settings = getSettingsFresh()
    const config = settings.webConsole ?? {}
    if (!config.enabled) {
      await this.stop()
      this.token = ''
      this.bindHost = '127.0.0.1'
      return { running: false, port: 0, token: '' }
    }

    const port = Number(config.port) || 6802
    if (port < 1024 || port > 65535) {
      await this.stop()
      this.lastError = 'Web 控制台端口必须在 1024-65535 之间'
      return { running: false, port: 0, token: '', error: this.lastError }
    }

    let token = String(config.token || '').trim()
    if (!token) {
      token = crypto.randomBytes(18).toString('hex')
      // 自动生成的令牌写回 settings，用户才能在设置页看到
      saveSettings({ ...settings, webConsole: { ...config, token } })
    } else if (isWeakConsoleToken(token)) {
      await this.stop()
      // 长度之外还要拒绝全相同/常见弱值，否则 "0000000000000000" 这类口令可被秒破
      this.lastError = 'Web 控制台令牌至少需要 16 个字符，且不能使用全相同或常见弱令牌'
      return { running: false, port: 0, token: '', error: this.lastError }
    }
    const scopedTokens = Array.isArray(config.tokens) ? config.tokens : []
    for (const entry of scopedTokens) {
      if (isWeakConsoleToken(String(entry?.token || ''))) {
        // 运行中新增弱令牌同样停服：热生效不能变成跳过校验
        await this.stop()
        this.lastError = 'Web 控制台细粒度令牌至少需要 16 个字符，且不能使用全相同或常见弱令牌'
        this.bindHost = '127.0.0.1'
        return { running: false, port: 0, token: '', error: this.lastError }
      }
    }

    // 白名单严格解析：非法规则拒绝启动，绝不允许把 '192.168.1.0/' 静默当成 /0
    const parsedAllowed = parseAllowedIps(config.allowedIps ?? [])
    if (parsedAllowed.error) {
      await this.stop()
      this.lastError = parsedAllowed.error
      this.bindHost = '127.0.0.1'
      return { running: false, port: 0, token: '', error: this.lastError }
    }
    const allowed = parsedAllowed.rules
    const loopbackOnly = allowed.length === 0 || allowed.every(rule => rule === '127.0.0.1' || rule === '::1' || rule === 'localhost')
    const bindHost = loopbackOnly ? '127.0.0.1' : '0.0.0.0'

    // LAN 模式必须加密：明文 HTTP 下同网段任何设备都能抓到 Bearer 令牌（等价 admin）。
    // 两条合规路径：① 配置证书/私钥走 HTTPS；② 只监听 127.0.0.1，由反向代理终止 TLS。
    const tlsPaths = this.resolveTlsPaths(config)
    if (tlsPaths.error) {
      await this.stop()
      this.lastError = tlsPaths.error
      return { running: false, port: 0, token: '', error: this.lastError }
    }
    if (!loopbackOnly && !tlsPaths.certPath) {
      await this.stop()
      this.lastError = webConsoleTlsError(runtimeMainLocale(), 'lan-requires-tls')
      return { running: false, port: 0, token: '', error: this.lastError }
    }

    // 监听签名：决定「要不要换一个监听实例」的全部因素——端口、白名单（同时决定绑定地址与放行名单）、
    // TLS 路径及证书/私钥文件的指纹（同路径下续期换了文件也能被发现）。
    //
    // 签名没变就走热生效，不重启、不清会话：主令牌、细粒度令牌（增删/改权限/lastUsedAt）与 trustProxy
    // 都是每次请求现读设置或实例字段，改完即生效。而细粒度令牌每用一次就写回一次 lastUsedAt，真实环境里
    // 这次保存会触发 store 监听再调一次 apply()，以前每一次都把监听重启，服务端会话表随之清空，
    // 用户每分钟被踢下线一次。
    // 注意：校验排在比较签名之前，运行中改出弱令牌或非法白名单时仍然停服并报错，热生效不等于跳过校验。
    const signature = JSON.stringify([
      port,
      allowed,
      tlsPaths.certPath,
      tlsPaths.keyPath,
      fileFingerprint(tlsPaths.certPath),
      fileFingerprint(tlsPaths.keyPath)
    ])
    if (this.server && signature === this.listenSignature) {
      this.token = token
      this.trustProxy = Boolean(config.trustProxy)
      this.lastError = ''
      return { running: true, port: this.actualPort, token }
    }

    await this.stop()
    const tls = this.loadTlsCredentials(config)
    if (tls.error) {
      this.lastError = tls.error
      return { running: false, port: 0, token: '', error: this.lastError }
    }
    this.token = token
    this.bindHost = bindHost
    this.tlsEnabled = Boolean(tls.options)
    this.trustProxy = Boolean(config.trustProxy)
    this.listenSignature = signature

    return await new Promise((resolve) => {
      const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
        this.handle(req, res, allowed).catch((error) => {
          logger.error('[WebConsole] Request failed:', error)
          this.sendJson(res, 500, { ok: false, error: 'Internal server error' })
        })
      }
      const server = tls.options ? https.createServer(tls.options, handler) : http.createServer(handler)
      server.on('error', (error) => {
        this.lastError = String(error)
        logger.error('[WebConsole] Failed to listen:', error)
        // 只有尚未进入 listening 的启动失败才能清空引用；运行期错误不能丢掉正在服务的实例
        if (!server.listening) {
          this.server = null
          this.bindHost = '127.0.0.1'
          resolve({ running: false, port: 0, token: '', error: this.lastError })
        }
      })
      server.listen(port, bindHost, () => {
        this.server = server
        this.actualPort = port
        this.lastError = ''
        logger.info(`[WebConsole] Listening on ${bindHost}:${port}`)
        resolve({ running: true, port, token })
      })
    })
  }

  async stop(): Promise<void> {
    clearPairingCodeValue(this as unknown as SessionHost)
    closeSseStreams(this as unknown as SseHost)
    flushAuditLog(this as unknown as AuditHost)
    this.sessions.clear()
    this.loginLimiter.clear()
    this.rateBuckets.clear()
    this.statusCache = null
    this.statusInflight = null
    this.trustProxy = false
    const server = this.server
    this.server = null
    this.actualPort = 0
    this.bindHost = '127.0.0.1'
    this.tlsEnabled = false
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // server.close() 只是停止接受新连接，已建立的 keep-alive 空闲连接会让回调迟迟不触发
      // （浏览器默认保活约 5 秒），先关空闲连接、再兜底断开全部连接，重启监听才不会卡顿。
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
  }

  getStatus() {
    loadAuditLog(this as unknown as AuditHost)
    const settings = getSettingsFresh()
    const config = settings.webConsole ?? {}
    const port = this.actualPort || Number(config.port) || 6802
    const tokens = Array.isArray(config.tokens) ? config.tokens : []
    const protocol = this.tlsEnabled ? 'https' : 'http'
    return {
      running: this.server !== null,
      port,
      url: this.server ? `${protocol}://${this.publicHost()}:${port}` : '',
      /** 是否以 HTTPS 监听（设置页据此提示） */
      tls: this.tlsEnabled,
      token: this.token || String(config.token || ''),
      /** 细粒度令牌数量（不含主令牌） */
      tokensCount: tokens.length,
      /** 当前有效的首次配对一次性码（未生成或已过期时为空） */
      pairing: isPairingCodeActive(this as unknown as SessionHost) ? { code: this.pairingCode, expiresAt: this.pairingExpiresAt } : { code: '', expiresAt: 0 },
      error: this.lastError,
      audit: this.auditLog.slice(-100)
    }
  }

  /**
   * 读取 HTTPS 证书/私钥。
   * 未配置返回空对象（走 HTTP，仅允许 loopback）；配置了但读不到/内容非法则返回 error 让 apply() 拒绝启动，
   * 避免"以为开了 HTTPS 实际还在明文"的静默降级。
   */
  /**
   * HTTPS 证书/私钥路径的基础校验：必须成对配置且都是绝对路径。
   *
   * 只在路径这一层校验，读文件留给 loadTlsCredentials：applyOnce 要先拿路径算监听签名，
   * 决定这次配置变更走热生效还是重启，热生效不该每次都去读一遍证书文件。
   */
  private resolveTlsPaths(config: WebConsoleSettings): { certPath: string; keyPath: string; error?: string } {
    const certPath = String(config.tlsCertPath || '').trim()
    const keyPath = String(config.tlsKeyPath || '').trim()
    if (!certPath && !keyPath) return { certPath, keyPath }
    // 错误文案会原样显示在设置页，按主进程语言生成
    const locale = runtimeMainLocale()
    if (!certPath || !keyPath) return { certPath, keyPath, error: webConsoleTlsError(locale, 'pair-required') }
    // 只接受绝对路径：相对路径的解析基准随 cwd 变化，容易被诱导读取任意文件
    if (!path.isAbsolute(certPath) || !path.isAbsolute(keyPath)) {
      return { certPath, keyPath, error: webConsoleTlsError(locale, 'absolute-path') }
    }
    return { certPath, keyPath }
  }

  /**
   * 读取 HTTPS 证书/私钥。
   * 未配置返回空对象（走 HTTP，仅允许 loopback）；配置了但读不到/内容非法则返回 error 让 apply() 拒绝启动，
   * 避免"以为开了 HTTPS 实际还在明文"的静默降级。
   */
  private loadTlsCredentials(config: WebConsoleSettings): { options?: https.ServerOptions; error?: string } {
    const { certPath, keyPath, error } = this.resolveTlsPaths(config)
    if (error) return { error }
    // 未配置证书：按 HTTP 监听（applyOnce 已保证此时只监听回环地址）
    if (!certPath) return {}
    try {
      const cert = fs.readFileSync(certPath)
      const key = fs.readFileSync(keyPath)
      // 用 tls.createSecureContext 提前校验，避免 listen 时才抛错导致服务半启动
      tls.createSecureContext({ cert, key })
      return { options: { cert, key } }
    } catch (error) {
      logger.error('[WebConsole] Failed to load TLS credentials:', error)
      return { error: webConsoleTlsError(runtimeMainLocale(), 'load-failed', error instanceof Error ? error.message : String(error)) }
    }
  }

  /** 远端可访问时展示本机局域网 IPv4，而不是只给回环地址（手机无法访问 127.0.0.1） */
  private publicHost(): string {
    if (this.bindHost === '127.0.0.1') return '127.0.0.1'
    const interfaces = os.networkInterfaces()
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal) return entry.address
      }
    }
    return '127.0.0.1'
  }

  /** 统一的 JSON 响应：no-store + nosniff，避免控制台数据被中间层缓存 */
  private sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    const data = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers
    })
    res.end(data)
  }

  private readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      // Content-Length 已经超限就不必读：立刻回 413，剩余字节直接丢弃
      const declared = Number(String(req.headers['content-length'] || ''))
      if (Number.isFinite(declared) && declared > MAX_BODY) {
        // 这个请求流之后只剩「丢弃」一个用途；万一它派发 error（连接异常时 Node 可能销毁未完成的请求流），
        // 没有监听器就是未捕获异常，所以留一个空监听器兜底
        req.on('error', () => {})
        req.resume()
        reject(new Error('Request body too large'))
        return
      }
      let size = 0
      const chunks: Buffer[] = []
      let settled = false
      // 超限后不 destroy 连接：继续把剩余数据读完丢弃，413 响应才有机会写回客户端；
      // 一旦 destroy，客户端在响应写出前就被重置，只会看到 socket hang up / ECONNRESET。
      // 同理响应不能带 Connection: close——请求体没读完就关连接，内核会对未读数据回 RST，
      // 客户端同样读不到响应（chunked 请求下实测间歇出现）。保持 keep-alive：Node 把剩余请求体
      // 丢弃后，这条连接照常处理下一个请求。
      // settle 之后 data/end 事件一律忽略；error 监听器保留，避免未处理的 error 事件。
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        chunks.length = 0
        reject(error)
      }
      req.on('data', (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (size > MAX_BODY) {
          fail(new Error('Request body too large'))
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (settled) return
        settled = true
        try {
          const raw = Buffer.concat(chunks).toString('utf-8')
          resolve(raw ? JSON.parse(raw) as Record<string, unknown> : {})
        } catch {
          reject(new Error('Invalid JSON body'))
        }
      })
      req.on('error', fail)
    })
  }

  // ── 以下为委托方法：方法名保持原样（单测直接调用它们），实现已下沉到 ./http/ ──

  /** 记一条审计（字段仍在本实例上，模块按结构取用） */
  private record(ip: string, action: string, detail: string, success: boolean) {
    recordAudit(this as unknown as AuditHost, ip, action, detail, success)
  }

  /** 首次访问审计时从磁盘载入历史 */
  private ensureAuditLoaded() {
    loadAuditLog(this as unknown as AuditHost)
  }

  /** 立即把审计日志写盘 */
  private flushAuditSync() {
    flushAuditLog(this as unknown as AuditHost)
  }

  /** 静态资源与文档（免鉴权） */
  private servePublic(pathname: string, res: http.ServerResponse): boolean {
    return servePublicAsset(this as unknown as StaticHost, pathname, res)
  }

  /** 一次性拉齐三类任务与全局统计；1.5s 内复用快照，并合并并发请求 */
  private async buildStatusPayload(): Promise<Record<string, unknown>> {
    const now = Date.now()
    if (this.statusCache && this.statusCache.expiresAt > now) return this.statusCache.payload
    if (this.statusInflight) return await this.statusInflight
    const inflight = (async () => {
      const payload = await buildStatusSnapshot()
      this.statusCache = { payload, expiresAt: Date.now() + 1500 }
      return payload
    })()
    this.statusInflight = inflight
    try {
      return await inflight
    } finally {
      if (this.statusInflight === inflight) this.statusInflight = null
    }
  }

  /** 队列只读视图 */
  private async buildQueuePayload(): Promise<Record<string, unknown>> {
    return await buildQueueSnapshot()
  }

  /** 取请求携带的凭据：Bearer 优先，其次服务端会话 Cookie */
  private presentedCredential(req: http.IncomingMessage): PresentedCredential {
    return presentedCredential(this as unknown as SessionHost, req)
  }

  /** 兼容旧调用点：只取令牌原文 */
  private presentedToken(req: http.IncomingMessage): string {
    return this.presentedCredential(req).token
  }

  /** 会话接口（登录/退出） */
  private async handleSession(req: http.IncomingMessage, res: http.ServerResponse, ip: string): Promise<boolean> {
    return await handleConsoleSession(this as unknown as SessionHost, req, res, ip)
  }

  /** 记录令牌最近使用时间（节流写盘） */
  private touchToken(tokenId: string) {
    touchTokenLastUsed(this as unknown as SessionHost, tokenId)
  }

  /** 生成首次配对一次性码 */
  createPairingCode(): { code: string; expiresAt: number } {
    return createPairingCodeValue(this as unknown as SessionHost)
  }

  /** 建立 SSE 长连接（Cookie 会话额外带 sessionId，退出后可定向关闭） */
  private attachEventStream(req: http.IncomingMessage, res: http.ServerResponse, token: string, ip: string, sessionId?: string) {
    attachSseStream(this as unknown as SseHost, req, res, token, ip, sessionId)
  }

  /** 服务端会话是否仍有效（SSE 每帧复检） */
  private isSessionActive(sessionId: string): boolean {
    return isSessionActive(this as unknown as SessionHost, sessionId)
  }

  /** 吊销会话后关闭该会话的全部 SSE 连接 */
  private closeSessionStreams(sessionId: string): void {
    closeSseStreamsBySession(this as unknown as SseHost, sessionId)
  }

  /** Host 头是否命中本机监听地址（0.0.0.0 时防 DNS rebinding） */
  private isAllowedHostHeader(hostHeader: string): boolean {
    const hostname = hostHeaderHostname(hostHeader)
    if (!hostname) return false
    if (this.bindHost === '127.0.0.1') return isLoopbackHostname(hostname)
    const allowed = new Set(['127.0.0.1', 'localhost', '::1'])
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal) allowed.add(entry.address)
      }
    }
    const machineName = os.hostname().toLowerCase()
    if (machineName) allowed.add(machineName)
    allowed.add(this.publicHost())
    return allowed.has(hostname)
  }

  /**
   * 反向代理场景下请求对外呈现的 Host：X-Forwarded-Host（取第一个值），没有或畸形时退回原始 Host。
   *
   * 只有显式开启 trustProxy、且 TCP 对端是本机回环地址时才采信：代理头可以被直连客户端伪造，
   * 而回环对端只可能是本机进程（用户自己架的反向代理就在其中）。对外部对端返回 null，
   * 调用方照旧用原始 Host 做本机地址名单与同源比较，行为与未开启 trustProxy 时完全一致。
   * 已知取舍：开启后来自回环的直连请求也不再套用本机地址名单——会话 Cookie 按域名隔离、
   * 同源校验照常进行，DNS rebinding 拿不到会话，这道纵深防线在这里让位给代理。
   */
  private forwardedHostHeader(req: http.IncomingMessage): string | null {
    if (!this.trustProxy) return null
    if (!isLoopbackAddress(req.socket.remoteAddress || '')) return null
    const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
    if (forwarded && hostHeaderHostname(forwarded)) return forwarded
    return String(req.headers.host || '').trim() || null
  }

  /** 只读接口令牌桶：返回需要等待的秒数，0 表示放行 */
  private rateLimit(route: RateLimitRoute, token: string, ip: string): number {
    const key = `${route}:${crypto.createHash('sha256').update(token).digest('hex')}:${ip}`
    const limits = route === 'status'
      ? { capacity: 60, refillPerSecond: 30 }
      : { capacity: 30, refillPerSecond: 15 }
    const result = this.rateBuckets.consume(key, limits)
    return result.allowed ? 0 : Math.max(1, Math.ceil(result.retryAfterMs / 1000))
  }

  /** 500 的详细错误只进日志，响应给客户端固定文案 */
  private logError(message: string, error: unknown): void {
    logger.error(message, error)
  }

  /** 计算并推送一帧 SSE 状态 */
  private async pushStatusFrame(): Promise<void> {
    await pushSseStatusFrame(this as unknown as SseHost)
  }

  /** 复检 SSE 订阅者令牌 */
  private recheckStreamAuth() {
    recheckSseAuth(this as unknown as SseHost)
  }

  /** 路由分发：鉴权顺序与状态码见 http/webConsoleRoutes */
  private async handle(req: http.IncomingMessage, res: http.ServerResponse, allowed: string[]) {
    await handleConsoleRequest(this as unknown as RouteHost, req, res, allowed)
  }
}

export const webConsoleServer = new WebConsoleServer()
