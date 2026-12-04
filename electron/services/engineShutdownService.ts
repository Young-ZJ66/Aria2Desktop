import { execFileSync, spawnSync } from 'child_process'
import * as net from 'net'
import * as path from 'path'
import { createLogger, type ScopedLogger } from '../utils/logger'
import { mainError } from '../utils/mainErrorCopy'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'

const logger = createLogger('EngineShutdownService')

/** 默认最长等待时间：与 Aria2ProcessManager 自身的优雅退出预算保持一致 */
export const DEFAULT_ENGINE_SHUTDOWN_MAX_WAIT_MS = 8000

export interface EngineProcessManagerLike {
  isRunning(): boolean
  stop(): Promise<boolean>
  getProcessInfo?: () => { isRunning?: boolean; pid?: number | null }
}

/** 端口占用者：pid + 可执行文件名 + 完整命令行（判断是否本应用启动的 aria2 要用到） */
export interface PortOccupant {
  pid: number
  /** 可执行文件名（含扩展名，如 aria2c.exe） */
  name: string
  /** 完整命令行；拿不到时为空串 */
  commandLine: string
}

/** 端口占用者的身份：只有 own-aria2（本应用、同一份 userData 启动的遗留实例）允许结束，其余一律不动 */
export type PortOccupantKind = 'own-aria2' | 'other-aria2' | 'non-aria2' | 'unknown'

export interface EngineShutdownOptions {
  /** 延迟获取管理器：安装流程开始时管理器可能尚未初始化 */
  getProcessManager: () => EngineProcessManagerLike | null
  /** 当前 RPC 端口；返回 null 表示本次不检查端口释放 */
  getPort?: () => number | null
  /** 注入端口探活，默认使用本机 TCP 连接探测 */
  isPortInUse?: (port: number) => Promise<boolean>
  /** 注入强杀实现，默认 Windows taskkill /F /T、其它平台 SIGKILL */
  forceKill?: (pid: number) => void | Promise<void>
  getPid?: (manager: EngineProcessManagerLike) => number | null
  /** 注入端口占用者识别，默认见 findPortOccupant；返回 null 表示识别不出唯一的占用进程 */
  getPortOccupant?: (port: number) => Promise<PortOccupant | null>
  /** 注入「占用端口的 aria2 是否本应用启动的」判断，默认按命令行是否带本 userData 路径（见 isOwnAria2CommandLine） */
  isOwnAria2?: (occupant: PortOccupant) => boolean | Promise<boolean>
  pollIntervalMs?: number
  /** 强杀后继续等待进程退出/端口释放的宽限时间 */
  forceKillWaitMs?: number
  sleep?: (ms: number) => Promise<void>
  logger?: ScopedLogger
}

export interface EngineShutdownResult {
  success: boolean
  /** 是否因为等待超时而执行了强杀 */
  forced: boolean
  /** 等满预算仍未确认进程退出且端口释放 */
  timedOut: boolean
  processExited: boolean
  portReleased: boolean
  waitedMs: number
  /** 端口最终未释放且识别过占用者时附带：本次检查的 RPC 端口 */
  port?: number | null
  /** 端口最终未释放时占用者的身份，供安装流程区分「该换端口」还是「手动结束残留进程」 */
  portOccupant?: PortOccupantKind
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 探测本机 TCP 端口是否仍有监听者。连接成功或超时都按“占用”处理，避免误判为已释放。 */
export function probeLocalPortInUse(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const socket = net.createConnection({ host: '127.0.0.1', port })

    const finish = (inUse: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(inUse)
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** 轮询等待端口释放；返回 true 表示在预算内释放。 */
export async function waitForPortRelease(
  port: number,
  timeoutMs: number,
  isPortInUse: (port: number) => Promise<boolean> = probeLocalPortInUse,
  intervalMs = 100
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  while (Date.now() <= deadline) {
    if (!(await isPortInUse(port))) return true
    if (Date.now() >= deadline) break
    await defaultSleep(intervalMs)
  }
  return false
}

/** 强制结束进程树：Windows 用 taskkill /F /T，类 Unix 用 SIGKILL。 */
export function forceKillProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' })
    } else {
      process.kill(pid, 'SIGKILL')
    }
  } catch (error) {
    logger.warn(`[EngineShutdownService] 强制结束进程 ${pid} 失败:`, error)
  }
}

/**
 * 重启安装前的引擎关闭服务。
 *
 * 设计要点：
 * - 不直接 await manager.stop()：Aria2ProcessManager.stop() 内部最长可能等 16 秒（优雅退出 8s + SIGTERM 8s），
 *   而更新流程只允许等 8 秒；因此启动 stop 后并发轮询 isRunning/端口。
 * - 超时后主动强杀进程树，并继续等待一个短宽限期，尽量保证新版本启动时端口已空闲。
 * - 故意不把“端口是否释放”混入 Aria2ProcessManager 的职责：管理器只知道自己的 child，端口可能被它的子进程或遗留实例占着。
 */
export class EngineShutdownService {
  private readonly options: EngineShutdownOptions
  private readonly log: ScopedLogger

  constructor(options: EngineShutdownOptions) {
    this.options = options
    this.log = options.logger ?? logger
  }

  async requestShutdownAndWait(maxWaitMs = DEFAULT_ENGINE_SHUTDOWN_MAX_WAIT_MS): Promise<EngineShutdownResult> {
    const startedAt = Date.now()
    const pollIntervalMs = Math.max(10, this.options.pollIntervalMs ?? 100)
    const forceKillWaitMs = Math.max(0, this.options.forceKillWaitMs ?? 3000)
    const sleep = this.options.sleep ?? defaultSleep
    const isPortInUse = this.options.isPortInUse ?? probeLocalPortInUse
    const port = this.options.getPort?.() ?? null

    let manager = this.options.getProcessManager()
    let stopPromise: Promise<boolean> | null = null
    if (manager && manager.isRunning()) {
      // 与轮询并发执行，避免 stop() 自身的长等待吃掉我们的 maxWaitMs 预算
      stopPromise = Promise.resolve()
        .then(() => manager!.stop())
        .catch((error) => {
          this.log.warn('[EngineShutdownService] manager.stop() 失败（继续轮询进程状态）:', error)
          return false
        })
    }

    const checkPortReleased = async (): Promise<boolean> => {
      if (port === null || !Number.isInteger(port) || port <= 0) return true
      try {
        return !(await isPortInUse(port))
      } catch (error) {
        this.log.warn(`[EngineShutdownService] 探测端口 ${port} 失败，按占用处理:`, error)
        return false
      }
    }

    let processExited = !manager || !manager.isRunning()
    let portReleased = await checkPortReleased()

    while ((!processExited || !portReleased) && Date.now() - startedAt < maxWaitMs) {
      await sleep(Math.min(pollIntervalMs, Math.max(1, maxWaitMs - (Date.now() - startedAt))))
      manager = this.options.getProcessManager()
      processExited = !manager || !manager.isRunning()
      if (!portReleased) portReleased = await checkPortReleased()
    }

    let forced = false
    let portOccupant: PortOccupantKind | undefined
    if (!processExited || !portReleased) {
      if (!processExited && manager) {
        const pid = this.options.getPid?.(manager) ?? manager.getProcessInfo?.()?.pid ?? null
        if (typeof pid === 'number' && pid > 0) {
          forced = true
          this.log.warn(`[EngineShutdownService] aria2 在 ${maxWaitMs}ms 内未退出，强制结束进程树 pid=${pid}`)
          try {
            if (this.options.forceKill) await this.options.forceKill(pid)
            else forceKillProcessTree(pid)
          } catch (error) {
            this.log.error('[EngineShutdownService] 强制结束 aria2 进程失败:', error)
          }
        } else {
          this.log.warn('[EngineShutdownService] aria2 未退出但拿不到 pid，无法强杀')
        }
      }

      const forceDeadline = Date.now() + forceKillWaitMs
      while ((!processExited || !portReleased) && Date.now() < forceDeadline) {
        await sleep(Math.min(pollIntervalMs, Math.max(1, forceDeadline - Date.now())))
        manager = this.options.getProcessManager()
        processExited = !manager || !manager.isRunning()
        if (!portReleased) portReleased = await checkPortReleased()
      }

      // 进程已经退出、端口却还被占着：占用者不是我们手里这个 child（它已经没了），要么是上次异常退出
      // 留下的遗留 aria2，要么是别的程序。只在确认是本应用（同一份 userData）启动的 aria2 时才结束它；
      // 其余一律不动——宁可让安装中止并报错，也不能误杀别人的进程
      if (processExited && !portReleased) {
        const identified = await this.identifyPortOccupant(port)
        portOccupant = identified.kind
        if (identified.kind === 'own-aria2' && identified.occupant) {
          const leftoverPid = identified.occupant.pid
          forced = true
          this.log.warn(`[EngineShutdownService] 本应用遗留的 aria2（pid=${leftoverPid}）仍占用端口 ${port}，结束它`)
          try {
            if (this.options.forceKill) await this.options.forceKill(leftoverPid)
            else forceKillProcessTree(leftoverPid)
          } catch (error) {
            this.log.error('[EngineShutdownService] 结束遗留 aria2 进程失败:', error)
          }
          const leftoverDeadline = Date.now() + forceKillWaitMs
          while (!portReleased && Date.now() < leftoverDeadline) {
            await sleep(Math.min(pollIntervalMs, Math.max(1, leftoverDeadline - Date.now())))
            portReleased = await checkPortReleased()
          }
        }
      }
    }

    // 不让仍在内部等待的 stop() 拖住调用方；它会在后台自然结束
    if (stopPromise) {
      await Promise.race([stopPromise.then(() => undefined), sleep(10)])
    }

    const success = processExited && portReleased
    const waitedMs = Date.now() - startedAt
    if (success) {
      this.log.info(
        `[EngineShutdownService] aria2 已关闭（进程退出=${processExited}, 端口释放=${portReleased}, 强制=${forced}, 耗时 ${waitedMs}ms）`
      )
    } else {
      this.log.warn(
        `[EngineShutdownService] 等待 aria2 关闭超时（进程退出=${processExited}, 端口释放=${portReleased}, 强制=${forced}, 耗时 ${waitedMs}ms）`
      )
    }

    return {
      success,
      forced,
      timedOut: !success,
      processExited,
      portReleased,
      waitedMs,
      // 只有「端口没释放且识别过占用者」时才附带这两项，其余结果的形状保持不变
      ...(portOccupant ? { port, portOccupant } : {})
    }
  }

  /**
   * 识别端口占用者。返回的 kind 供调用方决定报错方式：
   * own-aria2 = 本应用启动的遗留 aria2（可以结束）；其余身份都不动。
   */
  private async identifyPortOccupant(
    port: number | null
  ): Promise<{ kind: PortOccupantKind; occupant: PortOccupant | null }> {
    if (port === null || !Number.isInteger(port) || port <= 0) return { kind: 'unknown', occupant: null }
    const getPortOccupant = this.options.getPortOccupant ?? findPortOccupant
    const isOwnAria2 = this.options.isOwnAria2 ?? (async (occupant: PortOccupant): Promise<boolean> => {
      const userDataPath = await resolveUserDataPath()
      return userDataPath !== null && isOwnAria2CommandLine(occupant.commandLine, userDataPath)
    })
    try {
      const occupant = await getPortOccupant(port)
      if (!occupant || !Number.isInteger(occupant.pid) || occupant.pid <= 0) {
        this.log.warn(`[EngineShutdownService] 端口 ${port} 仍被占用，但无法确定占用进程，不做任何处理`)
        return { kind: 'unknown', occupant: null }
      }
      // 拿不到命令行就无从判断是不是本应用的进程：按未知处理，不动它
      if (!occupant.commandLine) return { kind: 'unknown', occupant }
      if (!isAria2ProcessName(occupant.name)) return { kind: 'non-aria2', occupant }
      return { kind: await isOwnAria2(occupant) ? 'own-aria2' : 'other-aria2', occupant }
    } catch (error) {
      this.log.warn(`[EngineShutdownService] 识别端口 ${port} 的占用进程失败:`, error)
      return { kind: 'unknown', occupant: null }
    }
  }
}

/** 取系统命令的 stdout；命令不存在、非零退出、超时都返回 null（调用方按「识别不出」处理） */
function captureCommandOutput(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return null
  }
}

/** 本地地址列（127.0.0.1:6800 / [::1]:6800 / [::ffff:127.0.0.1]:6800 / *:6800）的端口是否等于 port */
function localAddressHasPort(address: string, port: number): boolean {
  const separator = address.lastIndexOf(':')
  return separator >= 0 && Number(address.slice(separator + 1)) === port
}

function distinctPositiveInts(values: number[]): number[] {
  return Array.from(new Set(values.filter((value) => Number.isInteger(value) && value > 0)))
}

/** 解析 `netstat -ano -p TCP`：取 LISTENING 且本地端口等于 port 的行（最后一列是 pid） */
export function parseNetstatListeningPids(output: string, port: number): number[] {
  const pids: number[] = []
  for (const line of output.split(/\r?\n/)) {
    // TCP  LocalAddress  ForeignAddress  State  PID
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5 || parts[0] !== 'TCP' || parts[3] !== 'LISTENING') continue
    if (!localAddressHasPort(parts[1], port)) continue
    pids.push(Number(parts[4]))
  }
  return distinctPositiveInts(pids)
}

/** 解析 `ss -ltnp`：LISTEN 行形如 `LISTEN 0 128 127.0.0.1:6800 0.0.0.0:* users:(("aria2c",pid=4321,fd=7))` */
export function parseSsListeningPids(output: string, port: number): number[] {
  const pids: number[] = []
  for (const line of output.split(/\r?\n/)) {
    // State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port [Process]
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5 || parts[0] !== 'LISTEN') continue
    if (!localAddressHasPort(parts[3], port)) continue
    // 其它用户的进程看不到 pid 字段：这条监听无法归属，交给调用方回落别的命令
    const pidMatch = /pid=(\d+)/.exec(line)
    if (pidMatch) pids.push(Number(pidMatch[1]))
  }
  return distinctPositiveInts(pids)
}

/** 解析 `lsof -F p`：每个进程一行 `p<pid>` */
export function parseLsofPid(output: string): number[] {
  const pids: number[] = []
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith('p')) continue
    pids.push(Number(line.slice(1)))
  }
  return distinctPositiveInts(pids)
}

/** 取监听 port 的进程 pid 列表（去重） */
function findListeningPids(port: number): number[] {
  if (process.platform === 'win32') {
    return parseNetstatListeningPids(captureCommandOutput('netstat', ['-ano', '-p', 'TCP']) ?? '', port)
  }
  if (process.platform === 'darwin') {
    return parseLsofPid(captureCommandOutput('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'p']) ?? '')
  }
  const fromSs = parseSsListeningPids(captureCommandOutput('ss', ['-ltnp']) ?? '', port)
  if (fromSs.length > 0) return fromSs
  return parseLsofPid(captureCommandOutput('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'p']) ?? '')
}

/**
 * 查出监听本机某个端口的进程。返回 null 表示没查到、同一端口对应多个不同进程（说不清该结束谁）
 * 或系统命令不可用——这些情况一律不做任何处理。
 *
 * - Windows：`netstat -ano -p TCP`（LISTENING 行最后一列是 pid）；命令行用 PowerShell 的 CIM 查询
 *   （wmic 在新版 Windows 已被移除）
 * - Linux：`ss -ltnp`，看不到 pid（其它用户的进程）时回落 lsof
 * - macOS：lsof
 * 类 Unix 用 `ps -o args=` 取完整命令行；进程名取命令行第一个 token 的文件名。
 */
export async function findPortOccupant(port: number): Promise<PortOccupant | null> {
  if (!Number.isInteger(port) || port <= 0) return null
  const pids = findListeningPids(port)
  if (pids.length !== 1) return null
  const pid = pids[0]
  const commandLine = process.platform === 'win32'
    ? (captureCommandOutput('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}') | ForEach-Object { $_.CommandLine }`
    ]) ?? '').trim()
    : (captureCommandOutput('ps', ['-o', 'args=', '-p', String(pid)]) ?? '').trim()
  return { pid, name: processNameFromCommandLine(commandLine), commandLine }
}

/** 是否 aria2 主程序（aria2c / aria2c.exe），名字里带前后缀的包装脚本不算 */
export function isAria2ProcessName(name: string): boolean {
  return /^aria2c(\.exe)?$/i.test(path.basename(name.trim().replace(/\\/g, '/')))
}

/** 从命令行取可执行文件名：第一个 token（可能带引号）的文件名 */
export function processNameFromCommandLine(commandLine: string): string {
  const first = commandLine.trim().split(/\s+/)[0] ?? ''
  return path.basename(first.replace(/^"(.*)"$/, '$1').replace(/\\/g, '/'))
}

/**
 * 占用端口的 aria2 是否本应用启动的。本应用固定用 `--conf-path=<userData>/…` 启动 aria2，
 * 所以命令行里出现本 userData 路径即为本应用的进程；路径后面必须紧跟分隔符或结束，
 * 避免 Aria2Desktop 与 Aria2Desktop-2 这种只是前缀相同的另一份安装被误认。
 */
export function isOwnAria2CommandLine(commandLine: string, userDataPath: string): boolean {
  if (!commandLine || !userDataPath) return false
  const normalize = (value: string): string => {
    const unified = value.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    return process.platform === 'win32' ? unified.toLowerCase() : unified
  }
  const needle = normalize(userDataPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${needle}(?=$|[/\\s"'])`).test(normalize(commandLine))
}

/** 取本应用的 userData 路径；非 Electron 环境（单测）拿不到时返回 null，此时一律不认为占用者是本应用的进程 */
async function resolveUserDataPath(): Promise<string | null> {
  try {
    // 惰性引入：本服务被单测直接加载时 electron 不可用，顶层静态引入会让所有相关测试在链接期失败
    const { app } = await import('electron')
    return app.getPath('userData')
  } catch {
    return null
  }
}

/** 端口未释放时的可见错误：按占用者身份区分「换端口 / 关掉另一个 aria2」还是「手动结束残留进程」 */
function describeBlockedPort(result: EngineShutdownResult): string {
  const locale = runtimeMainLocale()
  const port = typeof result.port === 'number' ? result.port : undefined
  const params = port !== undefined ? { port } : undefined
  switch (result.portOccupant) {
    case 'other-aria2':
      return mainError(locale, 'engine.portOccupiedOtherAria2', params)
    case 'non-aria2':
      return mainError(locale, 'engine.portNonAria2', params)
    case 'own-aria2':
      return mainError(locale, 'engine.leftoverNotExited', params)
    default:
      return mainError(locale, 'engine.portNotReleased')
  }
}

/** 安装没能进行下去时重启下载引擎，避免用户留在没有引擎的状态；失败只记日志并带回结果 */
async function restartEngineAfterFailure(
  deps: RestartAndInstallDeps,
  log: ScopedLogger
): Promise<{ success: boolean; error?: string }> {
  try {
    const engineRestart = await deps.restartEngine()
    if (!engineRestart.success) {
      log.error('[UpdateInstall] 安装失败后重启 aria2 引擎也失败:', engineRestart.error)
    }
    return engineRestart
  } catch (error) {
    log.error('[UpdateInstall] 安装失败后重启 aria2 引擎异常:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export interface RestartAndInstallDeps {
  saveSession: (timeoutMs: number) => Promise<{ success: boolean; error?: string }>
  requestShutdownAndWait: (maxWaitMs: number) => Promise<EngineShutdownResult>
  restartAndInstall: () => Promise<{ success: boolean; error?: string }>
  restartEngine: () => Promise<{ success: boolean; error?: string }>
  logger?: ScopedLogger
}

export interface RestartAndInstallResult {
  success: boolean
  error?: string
  engineShutdown?: EngineShutdownResult
  engineRestart?: { success: boolean; error?: string }
}

/**
 * 更新安装编排：保存会话 → 等引擎退出/端口释放 → 打开安装程序；打开失败时重启引擎，避免用户留在“无引擎”状态。
 * 抽成纯编排函数便于单测覆盖三条关键路径（正常、超时强杀、openPath 失败重启）。
 */
export async function performRestartAndInstall(deps: RestartAndInstallDeps): Promise<RestartAndInstallResult> {
  const log = deps.logger ?? logger

  try {
    const saved = await deps.saveSession(3000)
    if (!saved.success) {
      log.warn('[UpdateInstall] 更新安装前保存 aria2 会话失败，未完成任务可能从恢复列表消失:', saved.error)
    }
  } catch (error) {
    log.warn('[UpdateInstall] 更新安装前保存 aria2 会话异常，继续安装流程:', error)
  }

  let engineShutdown: EngineShutdownResult | undefined
  let blockedPortError: string | undefined
  try {
    engineShutdown = await deps.requestShutdownAndWait(DEFAULT_ENGINE_SHUTDOWN_MAX_WAIT_MS)
    if (!engineShutdown.success) {
      if (engineShutdown.portReleased) {
        log.warn('[UpdateInstall] aria2 未能在预算内完全退出，安装程序仍将继续启动:', engineShutdown)
      } else {
        // 端口还被占着说明仍有进程在用 RPC 口，而且不是我们能结束的（确认属于本应用的遗留 aria2
        // 已在 requestShutdownAndWait 里处理掉）。带着占用的端口启动安装程序，新版本一起来就会撞车：
        // 中止安装并把明确的原因交给界面
        blockedPortError = describeBlockedPort(engineShutdown)
        log.error('[UpdateInstall] RPC 端口仍被占用，中止本次安装:', blockedPortError)
      }
    }
  } catch (error) {
    log.warn('[UpdateInstall] 等待 aria2 关闭时异常，继续安装流程:', error)
  }

  if (blockedPortError) {
    const engineRestart = await restartEngineAfterFailure(deps, log)
    return { success: false, error: blockedPortError, engineShutdown, engineRestart }
  }

  let installResult: { success: boolean; error?: string }
  try {
    installResult = await deps.restartAndInstall()
  } catch (error) {
    installResult = { success: false, error: error instanceof Error ? error.message : String(error) }
  }

  if (installResult.success) {
    return { success: true, engineShutdown }
  }

  const errorMessage = installResult.error || mainError(runtimeMainLocale(), 'update.installerLaunchFailed')
  log.error('[UpdateInstall] 启动安装程序失败，正在重启 aria2 引擎:', errorMessage)
  const engineRestart = await restartEngineAfterFailure(deps, log)
  return { success: false, error: errorMessage, engineShutdown, engineRestart }
}
