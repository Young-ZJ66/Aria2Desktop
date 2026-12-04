import { spawn, spawnSync, ChildProcess } from 'child_process'
import * as net from 'net'
import { chmodSync, existsSync, statSync } from 'fs'
import { app } from 'electron'
import { ResourceManager } from '../utils/resourceManager'
import { Aria2ConfigManager } from '../utils/aria2ConfigManager'
import { callAria2Rpc, Aria2RpcError } from '../utils/aria2Rpc'
import { createLogger } from '../utils/logger'
import { mainError } from '../utils/mainErrorCopy'
import type { MainErrorKey } from '../utils/mainErrorCopy'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import { appState } from '../utils/appState'
import { nextRestartDelayMs, shouldResetRetryCount } from '../utils/engineRestartCore'
import {
  describeMissingExecutableBit,
  executableModeFor,
  needsExecutableBit
} from '../utils/executablePermissionCore'

const logger = createLogger('Aria2ProcessManager')

/** 引擎错误统一走主进程文案表（message 会被上层分类器与对话框消费） */
function engineError(key: MainErrorKey, params?: Record<string, string | number>): string {
  return mainError(runtimeMainLocale(), key, params)
}

/**
 * RPC 关闭后等待 aria2 自行退出的宽限期。
 *
 * 实测（aria2 1.37.0 / Windows 11）：收到 `aria2.shutdown` 后进程要 **4.0–4.2 秒**才真正退出，
 * 原先的 3 秒几乎每次都超时，直接回退到进程信号关闭—— Windows 上那等于 `TerminateProcess`
 * 强杀，aria2 来不及收尾。日志里"未在 3 秒内退出"出现过 25 次，全是这么来的。
 *
 * 放宽到 8 秒后不再需要强杀；这段等待用户感知不到——退出流程里窗口与托盘已经先收掉了。
 */
const GRACEFUL_EXIT_GRACE_MS = 8000

/** Aria2 stdout 中不重要的日志模式（运行时噪音，无需转发） */
const IGNORED_STDOUT_PATTERNS = [
  'Serialized session',
  '[INFO]',
  '[DEBUG]',
  'Executing RPC method',
  'RPC: Accepted the connection',
  'Got EOF from peer',
  'Error occurred while reading HTTP request'
]

export interface Aria2ProcessConfig {
  executablePath?: string
  configPath?: string
  port?: number
  secret?: string
  downloadDir?: string
  enableRpc?: boolean
  rpcAllowOriginAll?: boolean
  rpcListenAll?: boolean
  rpcSecure?: boolean
  autoStart?: boolean
}

export class Aria2ProcessManager {
  private process: ChildProcess | null = null
  private config: Required<Aria2ProcessConfig>
  private isStarting = false
  private isStopping = false
  private retryCount = 0
  /** 本轮进程的启动时刻，退出时用来判断"上一次启动是否稳定过" */
  private spawnedAt = 0
  private maxRetries = 3
  private restartTimer: NodeJS.Timeout | null = null
  private pendingRestartTimer: NodeJS.Timeout | null = null
  /**
   * 进行中的 stop()/restart() 调用（并发合并用）。
   *
   * 为什么需要：IPC 的 aria2-stop 与 before-quit 的优雅关闭可能同时到达，
   * 并发 stop 会各自走一遍"RPC 保存会话 + 注册 exit 监听 + 8s 超时"；
   * 而 1.5s 内改两次需要重启的配置会让两个 restart 并发 spawn，抢同一端口。
   * 复用同一个 Promise 既省掉重复工作，也消除"B 的 start 被 A 的 stop 杀掉"这类交错。
   */
  private stopInFlight: Promise<boolean> | null = null
  private restartInFlight: Promise<boolean> | null = null
  /**
   * 进程代次：每次 spawn 自增，exit/error 处理器据此判断"这个事件属于哪一次 spawn"。
   * exit 事件是异步投递的——若不校验代次，旧进程迟到的 exit 会把**新进程**的引用清成 null
   * （于是 isRunning() 报 false 而 aria2 实际在跑，killIfRunning() 也再找不到该杀的句柄）。
   */
  private spawnToken = 0
  /**
   * 「引擎启动成功」回调。
   *
   * 为什么需要：aria2 的全局选项只存在于进程内存，重启后回到 aria2.conf 的值。
   * 速度调度这类"运行期下发"的状态必须在每次新进程起来后重新落地，
   * 否则自动重启（崩溃恢复）之后限速会静默消失，直到下一条规则切换。
   */
  private engineStartedListener: (() => void) | null = null
  /**
   * 「引擎意外退出」回调（崩溃后被安排自动重启时触发）。
   *
   * 为什么需要：崩溃恢复只写主进程日志，界面那边只是连接状态闪一下红再变绿，
   * 用户看到的是"下载卡了几秒又动了"，完全不知道发生过什么。
   */
  private engineCrashListener: ((retryCount: number) => void) | null = null
  private engineGaveUpListener: ((attempts: number) => void) | null = null
  private resourceManager: ResourceManager
  private configManager: Aria2ConfigManager
  /** 配置文件最后读取时的 mtime（供 getConfig 增量重载，避免每次 IPC 轮询全量读盘） */
  private configMtimeMs = -1
  /** aria2 stderr 最近若干行（启动失败时透出给用户，用于精确定位原因，如端口占用/坏配置/杀软拦截） */
  private stderrBuffer: string[] = []
  /**
   * 优雅关闭钩子（由 Aria2Controller 注入，通过 RPC aria2.shutdown 触发会话保存）。
   * Windows 上进程信号是强杀，先走 RPC 才能保存会话；所有停止/重启路径统一经过 stop()。
   * 入参是运行中进程**启动时**的 RPC 端口/密钥（见 runningRpc），可能已不同于当前配置。
   */
  private gracefulShutdownHook: ((rpc: { port: number; secret: string }) => Promise<void>) | null = null
  /**
   * 当前运行中的进程启动时实际监听的 RPC 端口/密钥（RPC 探活成功的那一刻记录，进程退出后清空）。
   *
   * 为什么不直接用 this.config：改端口/密钥后 updateConfig 会立刻改掉 this.config，
   * 而旧进程要到 1.5 秒后的自动重启才换掉。这段窗口里关闭/重启引擎，保存会话与
   * aria2.shutdown 必须按旧值发给旧进程——按新值发只会落空，stop() 随即回退成进程信号关闭。
   */
  private runningRpc: { port: number; secret: string } | null = null

  constructor(config: Partial<Aria2ProcessConfig> = {}) {
    this.resourceManager = ResourceManager.getInstance()
    this.config = this.normalizeConfig(config)
    this.configManager = new Aria2ConfigManager(this.config.configPath)
  }

  private normalizeConfig(config: Partial<Aria2ProcessConfig>): Required<Aria2ProcessConfig> {
    // 初始化资源管理器
    const resources = this.resourceManager.initializeResources()

    return {
      executablePath: config.executablePath || resources.executablePath,
      configPath: config.configPath || resources.configPath,
      port: config.port || 6800,
      secret: config.secret || '', // 默认不启用密钥
      downloadDir: config.downloadDir || app.getPath('downloads'),
      enableRpc: config.enableRpc ?? true,
      rpcAllowOriginAll: config.rpcAllowOriginAll ?? true,
      rpcListenAll: config.rpcListenAll ?? false,
      rpcSecure: config.rpcSecure ?? false,
      autoStart: config.autoStart ?? true
    }
  }

  private ensureDownloadDirectory(): void {
    // 会话文件必须指向 userData 下的绝对路径。
    // 旧版遗留的输入文件可能为相对路径（如 data/aria2/aria2.session），
    // aria2 会以自身工作目录为基址解析导致 File not found、启动失败。
    // 因此只要当前值与期望值不一致（含相对路径/缺失），即改写为绝对路径；等价时跳过写盘。
    const sessionPath = this.resourceManager.getSessionFilePath().replace(/\\/g, '/')

    const setSessionKeyIfNeeded = (key: 'input-file' | 'save-session'): void => {
      const current = this.configManager.getConfigValue(key)
      if (current !== sessionPath) {
        logger.info(`设置会话文件路径: ${key} = ${sessionPath}${current ? `（原值: ${current}）` : ''}`)
        this.configManager.setConfigValue(key, sessionPath)
      }
    }
    setSessionKeyIfNeeded('input-file')
    setSessionKeyIfNeeded('save-session')

    // 清理曾被误写入、但当前 aria2c 不支持的选项残留，避免启动时 Unknown option 告警。
    // 这两个键在旧版本里是设置页上的可见开关（BT 最大分片长度、Metalink 首选服务器），
    // aria2 1.37 根本没有对应选项，写了只会被忽略——界面已移除，配置里也别留着。
    for (const obsoleteKey of ['max-piece-length', 'metalink-servers']) {
      if (this.configManager.removeConfigKey(obsoleteKey)) {
        logger.info(`已从 aria2 配置文件移除不支持的 ${obsoleteKey} 选项`)
      }
    }

    // 不再验证或修改下载目录，完全交给Aria2处理
    logger.info('下载目录配置交给Aria2处理，不做任何修改')
  }

  public async start(): Promise<boolean> {
    // 判活用 exitCode/signalCode 而非 killed：killed 只在调用过 kill() 后才为 true，
    // 进程已死但 exit 事件未派发的窗口内，用 killed 会误报"已在运行"（start 谎报成功）。
    // doStop/killIfRunning 用的就是这套判定，这里保持同一口径。
    if (this.isProcessAlive()) {
      logger.info('Aria2 进程已经在运行')
      return true
    }

    if (this.isStarting) {
      logger.info('Aria2 进程正在启动中')
      return false
    }

    // stop 进行中（优雅关闭的 await 窗口内 process 尚未清空）不接受并发 start：
    // 此时返回成功是谎报——引擎马上会被停掉，UI 会显示运行中但引擎已死，且不会自动重启。
    if (this.isStopping) {
      logger.warn('Aria2 进程正在停止中，忽略本次启动请求')
      return false
    }

    // 应用退出流程已经开始：此后无论谁要求启动（改配置后的延迟重启、崩溃自动恢复）都不该再把引擎拉起来。
    // 否则"退出与重启并发"时，旧进程刚被优雅关掉、新进程又被启动，退出流程走完后它就成了没人管的孤儿。
    if (appState.hasShutdownStarted()) {
      logger.warn('应用正在退出，忽略本次引擎启动请求')
      return false
    }

    this.isStarting = true

    try {
      // 检查可执行文件是否存在
      if (!existsSync(this.config.executablePath)) {
        throw new Error(engineError('engine.executableMissing', { path: this.config.executablePath }))
      }

      // POSIX 上引擎必须带执行位，否则 spawn 抛 EACCES（macOS zip 被解压工具剥掉权限时就是这样）
      this.ensureEngineExecutable(this.config.executablePath)

      // 确保下载目录存在并更新配置
      this.ensureDownloadDirectory()

      // spawn 之前必须把本轮改动的配置（会话文件键等）同步落盘。
      // ensureDownloadDirectory 里的 setConfigValue/removeConfigKey 只排了微任务合批写盘，
      // 正常情况下会在本轮事件循环末尾写完，但进程启动/自动重启等时序可能先于微任务执行，
      // aria2 于是读到还没更新的 conf（Linux CI 上曾表现为 stderr 报
      // "Specify at least one URL." 后立刻退出，启动被判失败）。
      // 写盘失败不阻断启动：此时 aria2 会读到上一次的完整文件，比直接不启动更容易自愈。
      try {
        this.configManager.flushSave()
      } catch (error) {
        logger.error('启动前写入 aria2 配置失败，将使用现有配置文件启动:', error)
      }

      // 启动 Aria2 进程 - 简化启动命令，只使用配置文件
      const args = [
        `--conf-path=${this.config.configPath}`
      ]

      logger.info('启动 Aria2:', this.config.executablePath, args.join(' '))

      this.process = spawn(this.config.executablePath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true
      })
      // 代次必须紧跟 spawn 自增，并作为参数传给处理器（不用 this.spawnToken 现取，
      // 否则重启后旧进程的处理器会读到新代次而误判成"当前进程"）
      const token = ++this.spawnToken

      this.setupProcessHandlers(token)

      // 等待进程就绪：必须通过 RPC 协议层探测才算启动成功。
      // 仅"进程还活着"或"端口可连接"都不够——端口可能被其它程序占用，
      // 而 aria2 在配置错误时也可能长时间存活却永远不提供 RPC 服务。
      const rpcReady = await this.waitForRpcReady()
      if (!rpcReady) {
        throw new Error(engineError('engine.rpcNotReady', { port: this.config.port }))
      }

      logger.info('Aria2 进程启动成功, PID:', this.process?.pid)
      // 不在这里清 retryCount：一个"能起来、几秒后就崩"的引擎会因此无限循环。
      // 计数只在退出来发现本次存活超过 STABLE_UPTIME_MS 时清零（见 handleProcessExit）。
      this.spawnedAt = Date.now()
      this.stderrBuffer = [] // 清空历史错误，避免后续查询读到旧失败信息
      // 新进程的全局选项都是配置文件里的默认值，通知订阅者把它们重新下发
      try {
        this.engineStartedListener?.()
      } catch (error) {
        logger.error('[Aria2ProcessManager] 引擎启动回调执行失败:', error)
      }
      return true

    } catch (error) {
      logger.error('启动 Aria2 失败:', error)

      // 提供更详细的错误信息。
      // 注意：这里的分支必须与真实抛出点对应（可执行文件不存在 / 进程异常退出 / 启动超时），
      // 原先还列了 EADDRINUSE 与 "RPC 服务启动失败" 两个子串——它们在仓库里从不被抛出，
      // 属于永远不会命中的死分支，已删除（端口占用改由 waitForRpcReady 显式诊断）。
      if (error instanceof Error) {
        if (error.message.includes('ENOENT') || error.message.includes('可执行文件不存在')) {
          logger.error('错误原因: Aria2 可执行文件不存在')
        } else if (error.message.includes('EACCES')) {
          logger.error('错误原因: 权限不足，无法启动 Aria2')
        } else if (error.message.includes('异常退出')) {
          logger.error('错误原因: Aria2 启动后立即退出，通常是配置文件有问题（详见上方 stderr 输出）')
        } else if (error.message.includes('启动超时')) {
          logger.error('错误原因: Aria2 启动超时，可能是端口被占用或配置文件有问题')
        } else {
          logger.error('错误原因:', error.message)
        }
      }

      // 若已 spawn 成功但后续等待就绪失败，先强制终止进程再清引用，避免僵尸进程泄漏
      if (this.process && !this.process.killed) {
        try { this.process.kill('SIGKILL') } catch { /* 进程可能已退出，忽略 kill 失败 */ }
      }
      this.process = null
      this.runningRpc = null
      return false
    } finally {
      this.isStarting = false
    }
  }

  /**
   * 确保内置引擎在 POSIX 上带执行位。
   *
   * 随包分发的 aria2c 本来是 0755，但 macOS 的 zip 包、以及部分不保留权限位的解压/复制方式
   * 会让它变成 0644，此时 spawn 抛 EACCES，用户只看到"启动失败"，日志里也只有一句"权限不足"。
   * 这里先补所有者执行位（不动其余位），补不上再留下能照着做的说明——真正启动失败仍由
   * start() 的 catch 统一处理，避免两处报错。
   */
  private ensureEngineExecutable(filePath: string): void {
    if (process.platform === 'win32') return

    try {
      const mode = statSync(filePath).mode
      if (!needsExecutableBit(process.platform, mode)) return

      chmodSync(filePath, executableModeFor(mode))
      logger.warn('内置 aria2 引擎缺少执行权限，已自动补上:', filePath)
    } catch (error) {
      // 改不动（只读挂载、目录属主不是当前用户等）就只留说明，让后续 spawn 的 EACCES 报出来
      logger.error(describeMissingExecutableBit(filePath), error)
    }
  }

  /**
   * 等待 RPC 服务真正可用。
   *
   * 成功条件只有一条：用当前密钥调用 aria2.getVersion 成功。
   * - TCP 端口可连接但 JSON-RPC 不响应，说明端口被其它程序占用；
   * - 进程仍存活但 RPC 未就绪，说明 aria2 配置有问题（例如 enable-rpc=false）。
   * 这两种都必须让 start() 失败，否则界面会显示"运行中"而所有操作都不可用。
   */
  private async waitForRpcReady(timeoutMs = 15000): Promise<boolean> {
    const port = this.config.port
    const secret = this.configManager.getConfigValue('rpc-secret') || this.config.secret
    const rpcEnabled = (this.configManager.getConfigValue('enable-rpc') || 'true').toLowerCase() !== 'false'
    const startAt = Date.now()

    if (!rpcEnabled) {
      logger.error('Aria2 配置中 enable-rpc=false，内置引擎无法提供 RPC 服务')
      return false
    }

    while (Date.now() - startAt < timeoutMs) {
      // 进程已退出则直接失败
      if (!this.process || this.process.exitCode !== null || this.process.signalCode !== null) {
        throw new Error(engineError('engine.processExited', { code: this.process?.exitCode ?? 'unknown' }))
      }
      // 先做轻量 TCP 探测，避免每次都用 HTTP 超时等待；端口通了再验证协议层。
      if (await this.probePort(port)) {
        if (await this.probeRpc(port, secret)) {
          // 记下这个进程实际认的端口/密钥：之后优雅关闭、端口释放探测都以它为准（见 runningRpc）
          this.runningRpc = { port, secret }
          return true
        }
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }

    if (this.process && !this.process.killed) {
      if (await this.probePort(port)) {
        logger.error(
          `Aria2 RPC 端口 ${port} 上有服务在监听但不是本引擎（未返回有效 JSON-RPC 响应）：` +
          '该端口很可能被其它程序占用，请在引擎设置里更换 rpc-listen-port'
        )
      } else {
        logger.error(`Aria2 RPC 端口 ${port} 在 ${timeoutMs}ms 内未就绪，进程仍在运行`)
      }
      return false
    }
    throw new Error(engineError('engine.startTimeout'))
  }

  /** 尝试建立 TCP 连接探测端口，300ms 内未连上视为未就绪 */
  private probePort(port: number): Promise<boolean> {
    return new Promise(resolve => {
      const socket = new net.Socket()
      const done = (ok: boolean) => {
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(300)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
      socket.connect(port, '127.0.0.1')
    })
  }

  /**
   * 通过 aria2.getVersion 验证 RPC 协议层与密钥都正确。
   * 只有拿到版本信息才算就绪：认证失败/外来服务同样不可用，不能放行。
   */
  private async probeRpc(port: number, secret: string): Promise<boolean> {
    try {
      await callAria2Rpc({ port, secret, method: 'aria2.getVersion', timeoutMs: 1500 })
      return true
    } catch (error) {
      if (error instanceof Aria2RpcError) {
        logger.warn(`RPC 探测失败（端口 ${port}）：${error.message}`)
      }
      return false
    }
  }

  /** 等待端口释放（进程停止后 listen socket 立即释放，通常首轮即通过） */
  private async waitForPortRelease(port: number, timeoutMs: number): Promise<void> {
    const startAt = Date.now()
    while (Date.now() - startAt < timeoutMs) {
      if (!(await this.probePort(port))) return
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    logger.warn(`等待端口 ${port} 释放超时，继续后续操作`)
  }

  /** @param token 本次 spawn 的代次，exit/error 处理器据此忽略属于旧进程的迟到事件 */
  private setupProcessHandlers(token: number): void {
    if (!this.process) return

    this.process.stdout?.on('data', (data) => {
      const output = data.toString().trim()
      // 只输出有意义的内容，过滤空行和不重要的日志/RPC 相关输出
      // 引擎 stdout 属高频细节（aria2 log-level 已设为 warn），降级 debug：仅开发/排查时可见，不污染生产控制台
      if (output && !output.match(/^\s*$/) && IGNORED_STDOUT_PATTERNS.every(p => !output.includes(p))) {
        logger.debug('[Aria2 stdout]', output)
      }
    })

    this.process.stderr?.on('data', (data) => {
      const error = data.toString().trim()
      if (error && !error.match(/^\s*$/)) {
        logger.error('[Aria2 stderr]:', error)
        this.stderrBuffer.push(error)
        // 只保留最近 30 行，避免长日志撑爆内存
        if (this.stderrBuffer.length > 30) this.stderrBuffer.shift()
      }
    })

    this.process.on('error', (error) => {
      logger.error('Aria2 进程错误:', error)
      // spawn 失败（如可执行文件不存在）时 exit 不会触发，此处清理进程引用。
      // 代次校验：只处理属于本次 spawn 的事件，避免清掉后来者的引用。
      if (token === this.spawnToken && !this.process?.pid) {
        this.process = null
      }
    })

    this.process.on('exit', (code, signal) => {
      logger.info(`Aria2 进程退出: code=${code}, signal=${signal}`)
      this.handleProcessExit(code, signal, token)
    })
  }

  private handleProcessExit(code: number | null, signal: string | null, token: number): void {
    // 迟到的 exit（属于已被取代的旧进程）：只记日志，绝不动当前进程引用与重启计数，
    // 否则会把新进程的句柄清空（isRunning() 误报 false）或给新进程多安排一次重启。
    if (token !== this.spawnToken) {
      logger.warn(`忽略旧进程(代次 ${token})的 exit 事件，当前代次 ${this.spawnToken}`)
      return
    }

    this.process = null
    this.runningRpc = null

    // 手动停止、正常退出或被信号终止时，不自动重启
    if (this.isStopping || code === 0 || signal === 'SIGTERM' || signal === 'SIGKILL') {
      logger.info('Aria2 进程正常退出')
      return
    }

    // 上一次启动稳定存活过（>= STABLE_UPTIME_MS）才算"重新计数"，
    // 否则连续短命崩溃会一直被清零，重启上限形同虚设。
    const uptimeMs = this.spawnedAt > 0 ? Date.now() - this.spawnedAt : 0
    this.spawnedAt = 0
    if (shouldResetRetryCount(uptimeMs)) {
      this.retryCount = 0
    }

    // 异常退出时自动重启（与 autoStart 无关，重试次数限制）
    if (this.retryCount < this.maxRetries) {
      this.retryCount++
      const delayMs = nextRestartDelayMs(this.retryCount)
      logger.info(`Aria2 进程异常退出（存活 ${Math.round(uptimeMs / 1000)}s），${delayMs / 1000}秒后尝试第${this.retryCount}次重启`)

      try {
        this.engineCrashListener?.(this.retryCount)
      } catch (error) {
        logger.error('[Aria2ProcessManager] 引擎崩溃回调执行失败:', error)
      }

      this.restartTimer = setTimeout(() => {
        this.start().catch(error => {
          logger.error(`第${this.retryCount}次重启失败:`, error)
        })
      }, delayMs)
    } else {
      logger.error('Aria2 进程重启次数超限，停止自动重启')

      try {
        this.engineGaveUpListener?.(this.retryCount)
      } catch (error) {
        logger.error('[Aria2ProcessManager] 引擎放弃重启回调执行失败:', error)
      }
    }
  }

  /** 注入优雅关闭钩子（RPC shutdown，触发 aria2 save-session）；入参为运行中进程启动时的端口/密钥 */
  public setGracefulShutdown(hook: (rpc: { port: number; secret: string }) => Promise<void>): void {
    this.gracefulShutdownHook = hook
  }

  /**
   * 运行中进程启动时的 RPC 端口/密钥；进程不在或已退出时返回 null。
   * 调用方据此在"配置已被改动、旧进程还没换掉"的窗口期仍能连上旧进程。
   */
  public getRunningRpc(): { port: number; secret: string } | null {
    if (!this.runningRpc || !this.isProcessAlive()) return null
    return { ...this.runningRpc }
  }

  /** 订阅「引擎启动成功」事件（每次 spawn 成功后触发一次，含崩溃后的自动重启） */
  public setEngineStartedListener(listener: (() => void) | null): void {
    this.engineStartedListener = listener
  }

  /** 订阅「引擎意外退出」事件（仅在会触发自动重启的崩溃路径上触发） */
  public setEngineCrashListener(listener: ((retryCount: number) => void) | null): void {
    this.engineCrashListener = listener
  }

  /** 订阅「引擎放弃自动重启」事件（连续失败达到上限后触发一次） */
  public setEngineGaveUpListener(listener: ((attempts: number) => void) | null): void {
    this.engineGaveUpListener = listener
  }

  /**
   * 立即将待写的配置修改落盘（绕过微任务合批延迟）。
   * updateConfig 的写入默认由微任务异步落盘；若在 spawn 子进程前调用，
   * 需先 flush 确保 aria2 读到的是最新配置（如首启自动生成的 rpc-secret）。
   */
  public flushConfig(): void {
    this.configManager.flushSave()
  }

  /** 等待进程退出（轮询 exitCode），超时返回 false */
  private async waitForExit(timeoutMs: number): Promise<boolean> {
    const startAt = Date.now()
    while (Date.now() - startAt < timeoutMs) {
      if (!this.process || this.process.exitCode !== null || this.process.signalCode !== null) {
        return true
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return false
  }

  /**
   * 停止 Aria2 进程。
   *
   * 并发合并：IPC 的 aria2-stop 与退出流程的优雅关闭可能同时到达。
   * 重复执行没有意义，还会让两次调用各自注册 exit 监听、各自等 8 秒超时。
   */
  public stop(): Promise<boolean> {
    if (this.stopInFlight) return this.stopInFlight
    this.stopInFlight = this.doStop().finally(() => {
      this.stopInFlight = null
    })
    return this.stopInFlight
  }

  private async doStop(): Promise<boolean> {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }

    if (this.pendingRestartTimer) {
      clearTimeout(this.pendingRestartTimer)
      this.pendingRestartTimer = null
    }

    // isStopping 必须在任何 await **之前**置位：否则等待期间进程若异常退出，
    // handleProcessExit 会读到 isStopping=false 而安排"3 秒后自动重启"——
    // 那时应用可能已经退出，aria2 却被重新拉起成孤儿进程占着端口。
    this.isStopping = true
    try {
      if (!this.process || this.process.killed) {
        logger.info('Aria2 进程未运行')
        return true
      }

      logger.info('正在停止 Aria2 进程...')

      // 先尝试优雅关闭（RPC shutdown 会保存会话）；Windows 上直接发信号是强杀、不保存会话
      if (this.gracefulShutdownHook) {
        try {
          // 用进程**启动时**的端口/密钥去关：改过端口/密钥后 this.config 已是新值，而旧进程还在旧端口上、
          // 只认旧密钥；按新值发请求会落空，随后回退成进程信号关闭（Windows 上即强杀，会话不保存）。
          await this.gracefulShutdownHook(
            this.getRunningRpc() ?? {
              port: this.config.port,
              secret: this.configManager.getConfigValue('rpc-secret') || this.config.secret
            }
          )
          // RPC 关闭后等待进程自行退出
          if (await this.waitForExit(GRACEFUL_EXIT_GRACE_MS)) {
            this.process = null
            logger.info('Aria2 进程已通过 RPC 优雅停止')
            return true
          }
          // 等待超时：即将回退为强杀，aria2 可能来不及保存会话（排查会话丢失问题的关键线索）
          logger.warn(`RPC 关闭后 aria2 未在 ${GRACEFUL_EXIT_GRACE_MS / 1000} 秒内退出，回退为进程信号关闭（会话可能未保存）`)
        } catch {
          // RPC 不可用时回退到进程信号关闭
        }
      }

      // 信号关闭（此时进程仍存在：waitForExit 返回 false 才走到这里）
      const proc = this.process
      // 竞态兜底：等待期间进程恰好已退出（exit 处理器已清 this.process），视为停止成功
      if (!proc) {
        logger.info('Aria2 进程已在优雅关闭等待期间退出')
        this.process = null
        return true
      }
      // 进程已在退出中（exitCode 已置位），无需再发信号
      if (proc.exitCode !== null || proc.signalCode !== null) {
        this.process = null
        return true
      }

      proc.kill('SIGTERM')

      // 等待进程退出 - 确保完全退出（监听器挂在捕获的 proc 上，与 this.process 解耦）
      const exited = await new Promise<boolean>((resolve) => {
        let settled = false
        const finish = (ok: boolean) => {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          proc.removeListener('exit', onExit)
          resolve(ok)
        }

        const timeout = setTimeout(() => {
          // 兜底强杀。注意不依赖 kill() 的返回值：Windows 上 'SIGTERM' 与 'SIGKILL'
          // 走同一条 TerminateProcess（信号名被忽略），对已终止的进程 kill() 返回 false 且不抛错，
          // 因此这里按 PID 做一次系统级强杀（POSIX 上是真正的 SIGKILL）。
          logger.warn('进程信号关闭超时，尝试按 PID 强制终止')
          this.forceKillByPid(proc.pid)
          finish(false)
        }, 8000)

        const onExit = () => finish(true)

        proc.on('exit', onExit)
      })

      if (!exited) {
        // 未能确认退出：**不能**清句柄、更不能谎报成功——否则 killIfRunning() 与后续 stop()
        // 都再也找不到这个进程，它会一直占着 RPC 端口，下次启动的引擎连不上。
        logger.error(`Aria2 进程未在超时内退出（PID ${proc.pid ?? '未知'}），可能仍占用 RPC 端口`)
        return false
      }

      this.process = null
      logger.info('Aria2 进程已停止')
      return true
    } catch (error) {
      logger.error('停止 Aria2 进程失败:', error)
      return false
    } finally {
      this.isStopping = false
    }
  }

  /**
   * 按 PID 做系统级强杀（同步）。
   *
   * 为什么不用 child.kill()：它在 Windows 上无法区分 SIGTERM/SIGKILL，且对已终止的进程
   * 静默返回 false；按 PID 调用 taskkill 才是在"进程卡死、句柄仍在"时真正有效的手段。
   * 失败只记日志——调用方（stop 的兜底分支）已经会保留句柄并上报失败。
   */
  private forceKillByPid(pid: number | undefined): void {
    if (!pid) return
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
      } else {
        process.kill(pid, 'SIGKILL')
      }
      logger.info(`已按 PID 强制终止 Aria2 进程: ${pid}`)
    } catch (error) {
      logger.error(`按 PID 强制终止失败（PID ${pid}）:`, error)
    }
  }

  public isRunning(): boolean {
    return this.isProcessAlive()
  }

  /**
   * 进程判活：以退出信号/退出码为准（child_process 语义：任一非 null 即已退出）。
   * 不用 killed —— 它只在调用过 kill() 后才为 true，无法反映"已自行退出但 exit 事件
   * 尚未派发"的状态，会在那个窗口内误报运行中。
   */
  private isProcessAlive(): boolean {
    return this.process !== null &&
      this.process.exitCode === null &&
      this.process.signalCode === null
  }

  /**
   * 若 aria2 仍在运行则强制结束。
   *
   * **仅用于主进程异常退出前的兜底回收**（崩溃、`app.exit()` 等不经过 before-quit 的路径）：
   * Windows 不会因父进程退出而回收子进程，否则 aria2 会变成孤儿继续占着 RPC 端口，
   * 下次启动时自己的 aria2 会因端口占用而启动失败。
   *
   * 正在优雅停止中（isStopping）时直接跳过：那时 aria2 可能正在写会话文件，
   * 强杀会把它截断——比"让它自己退完"更糟。
   * 设计为同步返回：调用点在 `process.on('exit')` 里，只能执行同步操作，而 kill() 恰好是同步发信号。
   */
  public killIfRunning(): void {
    if (this.isStopping) return

    const child = this.process
    // exitCode/signalCode 均为 null 才说明进程仍活着（已在退出中的不必再发信号）
    if (child && child.exitCode === null && child.signalCode === null) {
      logger.info('应用退出兜底：结束仍存活的 aria2 进程')
      child.kill('SIGTERM')
    }
  }

  /** 返回 aria2 stderr 最近若干行（启动失败时由控制器拼入错误信息，方便定位原因） */
  public getLastStderr(): string {
    return this.stderrBuffer.join('\n')
  }

  public getConfig(): Required<Aria2ProcessConfig> {
    // 仅当配置文件 mtime 变化时才重载（复用缓存实例，避免每次 IPC 调用都读盘）
    const configPath = this.configManager.getConfigFilePath()
    try {
      const mtime = statSync(configPath).mtimeMs
      if (mtime !== this.configMtimeMs) {
        // 只有真正读到新内容才记住 mtime：读失败时留待下次重试，
        // 否则"基线不可读"会一直挂到文件下次被改动为止（期间写盘被拒）
        if (this.configManager.reload()) this.configMtimeMs = mtime
      }
    } catch {
      // 文件暂时不可读（如写入过程中）时仍尝试重载
      this.configManager.reload()
    }
    const actualConfigs = this.configManager.getRelevantConfigs()

    const result = {
      ...this.config,
      // 直接使用配置文件中的值；缺失时回退到当前内存配置
      downloadDir: actualConfigs.dir || '',
      port: actualConfigs.port ? parseInt(actualConfigs.port, 10) : this.config.port,
      secret: actualConfigs.secret || '',
      enableRpc: actualConfigs.enableRpc === undefined
        ? this.config.enableRpc
        : actualConfigs.enableRpc.toLowerCase() !== 'false',
      rpcAllowOriginAll: actualConfigs.rpcAllowOriginAll === undefined
        ? this.config.rpcAllowOriginAll
        : actualConfigs.rpcAllowOriginAll.toLowerCase() === 'true',
      rpcListenAll: actualConfigs.rpcListenAll === undefined
        ? this.config.rpcListenAll
        : actualConfigs.rpcListenAll.toLowerCase() === 'true',
      rpcSecure: actualConfigs.rpcSecure === undefined
        ? this.config.rpcSecure
        : actualConfigs.rpcSecure.toLowerCase() === 'true'
    }

    return result
  }

  public updateConfig(newConfig: Partial<Aria2ProcessConfig>): void {
    const oldConfig = { ...this.config }
    const mergedConfig = { ...this.config, ...newConfig }

    // 先写配置文件，成功后再更新内存值；写入失败时向上抛出，由 IPC 层反馈给用户
    const configUpdates: Record<string, string | number> = {}

    if (newConfig.port !== undefined) {
      configUpdates['rpc-listen-port'] = newConfig.port
    }

    if (newConfig.secret !== undefined) {
      if (newConfig.secret && newConfig.secret.trim() !== '') {
        configUpdates['rpc-secret'] = newConfig.secret
      } else {
        // 如果密钥为空，注释掉配置文件中的 rpc-secret 行
        this.configManager.commentConfigValue('rpc-secret')
      }
    }

    if (newConfig.downloadDir !== undefined && newConfig.downloadDir.trim() !== '') {
      // 只做路径规范化，目录是否可用交给 Aria2 处理
      configUpdates['dir'] = newConfig.downloadDir.trim().replace(/\\/g, '/')
    }

    // RPC 启动项必须落盘，否则重启后页面上的开关会被无声还原。
    if (newConfig.enableRpc !== undefined) {
      configUpdates['enable-rpc'] = newConfig.enableRpc ? 'true' : 'false'
    }
    if (newConfig.rpcAllowOriginAll !== undefined) {
      configUpdates['rpc-allow-origin-all'] = newConfig.rpcAllowOriginAll ? 'true' : 'false'
    }
    if (newConfig.rpcListenAll !== undefined) {
      configUpdates['rpc-listen-all'] = newConfig.rpcListenAll ? 'true' : 'false'
    }
    if (newConfig.rpcSecure !== undefined) {
      configUpdates['rpc-secure'] = newConfig.rpcSecure ? 'true' : 'false'
    }

    if (Object.keys(configUpdates).length > 0) {
      this.configManager.setMultipleConfigs(configUpdates)
      this.configManager.flushSave()
    }

    this.config = mergedConfig

    // 检查是否有需要重启才能生效的配置变更
    const needsRestart = this.checkIfRestartNeeded(oldConfig, this.config)
    if (needsRestart && this.isRunning()) {
      logger.info('检测到需要重启的配置变更，将自动重启 Aria2 服务')
      // 覆盖前必须先清掉上一个待执行的重启：否则 1.5 秒内改两次配置会留下两个定时器，
      // 两次 restart 并发执行（抢同一端口 + 互相 stop/start），属最难排查的一类故障。
      if (this.pendingRestartTimer) {
        clearTimeout(this.pendingRestartTimer)
        this.pendingRestartTimer = null
      }
      // 保存定时器引用，stop() 时可取消，避免退出后复活子进程
      this.pendingRestartTimer = setTimeout(async () => {
        this.pendingRestartTimer = null
        try {
          // 等待配置文件写入完成
          await this.waitForConfigFileSync()
          // 执行重启
          await this.restart()
        } catch (error) {
          logger.error('自动重启 Aria2 失败:', error)
        }
      }, 1500) // 1.5 秒缓冲，确保配置文件完全写入后再重启
    }
  }

  // 等待配置文件同步完成
  private async waitForConfigFileSync(): Promise<void> {
    // 等待文件系统同步
    await new Promise(resolve => setTimeout(resolve, 800))

    // 验证配置文件是否可读
    let attempts = 0
    const maxAttempts = 5

    while (attempts < maxAttempts) {
      // reload 的返回值表示是否真读到了可用基线。此前它把读失败吞成"写默认配置"，
      // 导致这个重试循环永远不会重试（死代码）且反而覆盖用户配置——现在两者都修好了。
      if (this.configManager.reload()) return
      attempts++

      if (attempts >= maxAttempts) {
        logger.error('配置文件同步验证失败：连续多次无法读取 aria2.conf')
        throw new Error(engineError('engine.configSyncVerifyFailed'))
      }

      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }

  private checkIfRestartNeeded(oldConfig: Required<Aria2ProcessConfig>, newConfig: Required<Aria2ProcessConfig>): boolean {
    // 以下配置变更需要重启才能生效
    const restartRequiredFields: (keyof Aria2ProcessConfig)[] = [
      'port',
      'secret',
      'downloadDir',
      'enableRpc',
      'rpcAllowOriginAll',
      'rpcListenAll',
      'rpcSecure'
    ]

    return restartRequiredFields.some(field => oldConfig[field] !== newConfig[field])
  }

  /**
   * 用户主动"启动"引擎前清零重试计数。
   *
   * 为什么需要：崩溃回环会耗掉 3 次重试并进入"放弃自动重启"。用户把配置改好、
   * 手动点一次"启动"之后计数仍是 3，此时引擎只要再崩一次就会立刻再放弃——
   * 表现成"点启动也没用，崩一次就彻底不重启了"。手动动作代表用户重新授权重试。
   */
  public resetRestartCounter(): void {
    this.retryCount = 0
  }

  /**
   * 重启 Aria2 进程。
   *
   * 并发合并：1.5s 内改两次需要重启的配置、或用户连点两次"重启"都会并发进入这里，
   * 两个 restart 各自 stop+start 会抢同一端口，最终把重试计数耗尽导致"引擎再也起不来"。
   */
  public restart(): Promise<boolean> {
    if (this.restartInFlight) {
      logger.info('已有重启正在进行，合并本次重启请求')
      return this.restartInFlight
    }
    // 用户主动重启：重试计数从零开始（否则崩溃过几次后一次手动重启就"超限"）
    this.retryCount = 0
    this.restartInFlight = this.doRestart().finally(() => {
      this.restartInFlight = null
    })
    return this.restartInFlight
  }

  private async doRestart(): Promise<boolean> {
    if (this.isStarting) {
      logger.info('进程正在启动中，无法重启')
      return false
    }

    logger.info('开始重启 Aria2 进程...')

    // 记下旧进程实际在监听的端口：stop 之后 runningRpc 就清空了，而刚改过端口时它 != this.config.port
    const previousRpc = this.getRunningRpc()

    try {
      // 先停止进程（stop 内部会先走 RPC 优雅关闭，保存会话后再退出）
      const stopSuccess = await this.stop()
      if (!stopSuccess) {
        throw new Error(engineError('engine.stopFailed'))
      }

      // stop 期间应用可能已经开始退出（退出流程自己也会 stop 引擎）：这时不能再 start，
      // 否则退出流程结束后新进程就成了没人管的孤儿
      if (appState.hasShutdownStarted()) {
        logger.warn('应用正在退出，取消本次引擎重启')
        return false
      }

      // 等待进程完全清理
      await this.waitForProcessCleanup()

      // 等待端口释放（探活循环，通常瞬时完成，替代原先固定 2 秒等待）。
      // 刚改过端口时新旧端口都要确认：旧端口上退出中的旧进程必须真的走掉，
      // 否则重启后新旧两个引擎同时存在，界面上连的是新的、下载却留在旧的里面。
      logger.info('等待端口完全释放...')
      const portsToRelease = previousRpc && previousRpc.port !== this.config.port
        ? [previousRpc.port, this.config.port]
        : [this.config.port]
      for (const port of portsToRelease) {
        await this.waitForPortRelease(port, 5000)
      }
      await new Promise(resolve => setTimeout(resolve, 300))

      // 启动进程
      const startSuccess = await this.start()
      if (!startSuccess) {
        throw new Error(engineError('engine.startProcessFailed'))
      }

      logger.info('Aria2 进程重启成功')
      return true
    } catch (error) {
      logger.error('重启 Aria2 进程失败:', error)
      return false
    }
  }

  private async waitForProcessCleanup(): Promise<void> {
    // 等待进程完全退出（stop 已 await exit，这里做兜底轮询）
    let attempts = 0
    const maxAttempts = 20

    while (attempts < maxAttempts) {
      // 检查进程是否还在运行
      if (!this.isRunning()) {
        break
      }

      await new Promise(resolve => setTimeout(resolve, 500))
      attempts++
    }

    // 短暂缓冲，让句柄清理完成（端口释放由 restart 中的探活循环处理）
    await new Promise(resolve => setTimeout(resolve, 200))
  }

  public getProcessInfo() {
    return {
      isRunning: this.isRunning(),
      pid: this.process?.pid,
      retryCount: this.retryCount,
      config: this.getConfig(), // 使用getConfig()读取配置文件中的最新值
      isAria2Available: this.resourceManager.isAria2Available(),
      resourceInfo: this.resourceManager.getResourceInfo()
    }
  }

  /**
   * 将运行时会话级全局选项持久化到 aria2 配置文件，
   * 使 aria2 进程重启（如每次软件启动）后仍能自动应用（如 max-mmap-limit）。
   */
  public saveGlobalOptionsToConfig(options: Record<string, string | number | null>): void {
    if (!options || Object.keys(options).length === 0) return

    // 键名白名单校验：
    // 1. 仅接受合法的 aria2 选项名格式（小写字母/数字/连字符），阻止任意内容写入配置文件
    // 2. 拒绝 on-download-* / on-bt-download-* 等执行外部命令的钩子选项，防止等价 RCE
    const BLOCKED_OPTION_PATTERN = /^on-(download|bt-download)-/
    const KEY_NAME_PATTERN = /^[a-z][a-z0-9-]*$/
    // 值里不得带换行/回车等控制字符：aria2.conf 是"一行一个 key=value"的纯文本，
    // 值中只要有一个换行，后半段就会成为一条独立配置（例如 on-download-complete=...），
    // 等于绕过上面的键名白名单向配置文件注入任意选项。
    // 控制字符类是刻意为之（拦下值里的换行/回车就是本检查的职责），关掉 no-control-regex
    // eslint-disable-next-line no-control-regex
    const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
    const safeOptions: Record<string, string | number> = {}
    const keysToClear: string[] = []

    for (const [key, value] of Object.entries(options)) {
      if (!KEY_NAME_PATTERN.test(key) || BLOCKED_OPTION_PATTERN.test(key)) {
        logger.warn(`[Aria2ProcessManager] Blocked unsafe global option: ${key}`)
        continue
      }
      // null 或空字符串表达"清除该选项"（例如用户在 RPC 页清空了密钥/证书路径）。
      // 旧实现直接跳过空值，导致清空操作看起来保存成功、重启后旧值又回来了。
      if (value === null || (typeof value === 'string' && value.trim() === '')) {
        keysToClear.push(key)
        continue
      }
      if (typeof value === 'string' || typeof value === 'number') {
        // 值层面的兜底：拒绝 NaN / Infinity。
        // 渲染层若把 NaN 当数字传下来（历史上确实发生过：范围型选项
        // 如 dht-listen-port 返回 "6881-6999" 被 Number() 成 NaN），
        // 写进 aria2.conf 会让引擎下次启动直接报 Bad range 拒绝启动。
        if (typeof value === 'number' && !Number.isFinite(value)) {
          logger.warn(`[Aria2ProcessManager] Blocked non-finite global option value: ${key}=${String(value)}`)
          continue
        }
        if (typeof value === 'string' && /^(nan|infinity|-infinity)$/i.test(value.trim())) {
          logger.warn(`[Aria2ProcessManager] Blocked non-finite global option value: ${key}=${value}`)
          continue
        }
        if (CONTROL_CHAR_PATTERN.test(String(value))) {
          // 发现即整体拒绝：抛错发生在任何写入之前，一项都不会落盘
          throw new Error(engineError('engine.configWriteFailed', {
            detail: `配置项 "${key}" 的值含有换行或控制字符 (the value of "${key}" contains a newline or control character)`
          }))
        }
        safeOptions[key] = value
      }
    }

    if (Object.keys(safeOptions).length === 0 && keysToClear.length === 0) return
    // 重新加载配置文件，确保基于最新文件内容写入
    if (!this.configManager.reload()) {
      throw new Error(engineError('engine.configReadFailed'))
    }
    if (Object.keys(safeOptions).length > 0) {
      this.configManager.setMultipleConfigs(safeOptions)
    }
    for (const key of keysToClear) {
      this.configManager.commentConfigValue(key)
    }
    this.configManager.flushSave()
  }

  public isAria2Available(): boolean {
    return this.resourceManager.isAria2Available()
  }

  /**
   * 单例已存在时同步外部传入的最新配置（仅更新内存值，不写文件、不触发重启）。
   * 文件写入与重启判定由 updateConfig 负责，避免应用每次启动都重写配置文件。
   */
  public syncConfig(config: Partial<Aria2ProcessConfig>): void {
    const normalized = this.normalizeConfig(config)
    const keys = Object.keys(normalized) as (keyof Required<Aria2ProcessConfig>)[]
    const changed = keys.some(k => normalized[k] !== this.config[k])
    if (changed) {
      this.config = normalized
    }
  }
}

// 单例模式
let aria2Manager: Aria2ProcessManager | null = null

export function getAria2ProcessManager(config?: Partial<Aria2ProcessConfig>): Aria2ProcessManager {
  if (!aria2Manager) {
    aria2Manager = new Aria2ProcessManager(config)
  } else if (config) {
    // 已存在实例时同步最新配置，避免"改了端口不生效"的单例配置失效问题
    aria2Manager.syncConfig(config)
  }
  return aria2Manager
}
