import { app } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import * as crypto from 'crypto'
import { getAria2ProcessManager } from '../managers/Aria2ProcessManager'
import type { Aria2ProcessManager, Aria2ProcessConfig } from '../managers/Aria2ProcessManager'
import { WindowController } from './WindowController'
import { registerSecureHandler } from '../utils/ipcSecurity'
import { callAria2Rpc, classifyRpcPortProbe } from '../utils/aria2Rpc'
import { getSettingsFresh, saveSettings } from '../utils/settingsAccessor'
import { activeRpcOptions, getActiveRpcConfig } from '../utils/activeRpcConfig'
// 注意：主进程产物是 CJS，运行时无法解析 @/ 别名，必须用相对路径引入 src/shared
import { isLocalEngineAddress } from '../../src/shared/localEngine'
// 仅类型引用：IPC 入参的形状以共享类型为准，避免主/渲染两侧各写一份而漂移
import type { Aria2UpdateConfig } from '../../src/shared/electronBridge'
import { createLogger } from '../utils/logger'
import { mainError } from '../utils/mainErrorCopy'
import type { MainErrorKey } from '../utils/mainErrorCopy'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import { DEFAULT_ENGINE_SHUTDOWN_MAX_WAIT_MS, EngineShutdownService, waitForPortRelease } from '../services/engineShutdownService'
import type { EngineShutdownResult } from '../services/engineShutdownService'
import type { AppSettings } from '../types/store'
// 导入的引擎字段抽取是纯函数（不依赖 electron），见 utils/settingsSync
import { extractImportedEngineSettings } from '../utils/settingsSync'

const logger = createLogger('Aria2Controller')

/** 引擎相关错误统一走主进程文案表：这些 message 会进对话框，英文界面不能抛中文 */
function engineError(key: MainErrorKey, params?: Record<string, string | number>): string {
  return mainError(runtimeMainLocale(), key, params)
}

/** 端口号合法范围（1024 以下为系统保留端口，65535 为上限） */
const MIN_PORT = 1024
const MAX_PORT = 65535

export class Aria2Controller {
  private aria2Manager: Aria2ProcessManager | null = null
  /**
   * 「引擎启动成功」回调（由 main.ts 注入，目前用于速度调度：新进程的全局选项
   * 都是配置文件默认值，需要把当前规则的限速重新下发）。
   * 管理器是懒创建的，所以这里要暂存，创建时再挂上。
   */
  private engineStartedListener: (() => void) | null = null
  /** 「引擎意外退出」回调（由 main.ts 注入，用于告诉渲染层"刚才卡的那几秒发生了什么"） */
  private engineCrashListener: ((retryCount: number) => void) | null = null
  private engineGaveUpListener: ((attempts: number) => void) | null = null
  private windowController: WindowController
  /**
   * 供 ipcSecurity 工厂使用的窗口取值器（口径与原 validateSender 一致，
   * 延迟到事件触发时才取主窗口，故构造期 windowController 字段尚未赋值也无影响）
   */
  private windowRef = () => this.windowController.getMainWindow()

  /**
   * 是否已请求过 aria2 优雅关闭。
   * 置位后 aria2 会自行保存会话并退出，此时进程退出兜底**不应**再强杀它（会截断正在写的会话文件）。
   */
  private shutdownRequested = false

  /**
   * 「导入设置后需要重启引擎才能生效」的待投递标记。
   *
   * 导入动作发生在 IPC 里，而渲染层此时可能还没挂好监听（冷启动/窗口刚重建），
   * 直接 send 会石沉大海。这里先记标记，由 main.ts 在渲染层就绪时统一补投一次。
   */
  private pendingEngineRestartNotice = false

  /** 注：本类不再持有 store —— settings 读写统一走 utils/settingsAccessor */
  constructor(windowController: WindowController) {
    this.windowController = windowController

    /**
     * 退出兜底：回收 aria2，避免主进程异常退出后留下孤儿进程占住 RPC 端口。
     *
     * 为什么需要：Windows 不会因父进程退出而回收子进程，而"崩溃"与 `app.exit()` 都不经过 before-quit，
     * 没有这条兜底时 aria2 会继续在后台跑着，导致下次启动引擎因端口占用失败。
     *
     * 为什么可行：`process.on('exit')` 里只能做同步操作，而 `child.kill()` 恰好是同步发信号。
     * 两种情况明确跳过（都由 killIfRunning 与 shutdownRequested 处理）：
     * - 已请求优雅关闭（aria2 正在自行保存会话并退出）；
     * - 正在停止过程中（manager 内部按 isStopping 判断）。
     *
     * 本类在 main.ts 中只实例化一次，因此不会累积多个 exit 监听。
     */
    process.on('exit', () => {
      if (this.shutdownRequested) return
      this.aria2Manager?.killIfRunning()
    })
  }

  public async initialize() {
    try {
      // 直读：此处要取"当前权威密钥"，作为后续自动生成 / 从 conf 回填判定的基准，
      // 不能使用可能滞后的缓存值
      const settings = getSettingsFresh()
      const aria2Settings = settings.aria2 || {}

      const settingsSecret = String(aria2Settings.secret || '')
      const localPort = Number(aria2Settings.port) || 6800

      const aria2Config = {
        port: localPort,
        secret: settingsSecret,
        downloadDir: aria2Settings.downloadDir ? String(aria2Settings.downloadDir) : app.getPath('downloads'),
        autoStart: aria2Settings.autoStart !== undefined ? Boolean(aria2Settings.autoStart) : true,
        enableRpc: aria2Settings.enableRpc !== undefined ? Boolean(aria2Settings.enableRpc) : true,
        rpcAllowOriginAll: aria2Settings.rpcAllowOriginAll !== undefined ? Boolean(aria2Settings.rpcAllowOriginAll) : true,
        rpcListenAll: aria2Settings.rpcListenAll !== undefined ? Boolean(aria2Settings.rpcListenAll) : false,
        rpcSecure: aria2Settings.rpcSecure !== undefined ? Boolean(aria2Settings.rpcSecure) : false
      }

      this.aria2Manager = getAria2ProcessManager(aria2Config)
      this.aria2Manager.setEngineStartedListener(this.engineStartedListener)
      this.aria2Manager.setEngineCrashListener(this.engineCrashListener)
      this.aria2Manager.setEngineGaveUpListener(this.engineGaveUpListener)

      /**
       * 密钥权威来源是 aria2.conf 中的 rpc-secret —— 它才决定 aria2 是否要求 token。
       * settings 与 conf 可能因以下原因不同步：
       *  - 导入设置（导出时密钥脱敏为 ***，导入时清空为 ''）
       *  - 用户手工编辑 aria2.conf
       * 此时若只信任 settings，会出现"aria2 要求 token 而前端不带 token"→ 连接失败。
       * 因此 conf 有值时一律以 conf 为准，回填 settings 与本地连接预设。
       */
      const confSecret = String(this.aria2Manager.getConfig().secret || '')

      /**
       * conf 与 settings 都没有密钥、且用户从未显式管理过密钥时，自动生成随机 secret（仅一次）。
       * 背景：默认配置 rpc-allow-origin-all=true（渲染层 file:// 的 null origin 跨源
       * 访问 localhost RPC 依赖它）+ 无密钥时，用户浏览器中的任意恶意网页可通过 CORS
       * 直接调用本机 aria2 RPC（addUri 指定 dir/out 写任意文件等）。
       * 用户在设置页显式保存过密钥配置（含主动清空）后 secretAutogenerated=false，
       * 尊重"无密钥"的显式选择，不再自动生成。
       */
      let secret = confSecret || settingsSecret
      let secretGenerated = false
      // 只在「用户从未管理过密钥」（标记为 undefined）时生成。
      // 用 `=== undefined` 而不是 `!flag`：用户显式清空密钥后标记是 false，
      // 那也是一次明确的用户选择——旧写法把 false 当"没标记"，
      // 于是每次启动都重新生成密钥、写进 aria2.conf，悄悄推翻用户的选择，
      // 并让按「无密钥」配置好的外部 RPC 客户端在下次启动后静默失效。
      if (!secret && aria2Settings.secretAutogenerated === undefined) {
        secret = crypto.randomBytes(16).toString('hex')
        secretGenerated = true
        logger.info('已自动生成 aria2 RPC secret（防止浏览器跨源调用本机 RPC）')
      }

      // 日志脱敏：不打印 RPC secret
      logger.info('初始化 Aria2，配置：', {
        port: aria2Config.port,
        downloadDir: aria2Config.downloadDir,
        autoStart: aria2Config.autoStart,
        secret: secret ? '***' : ''
      })

      // conf 缺密钥时才写回（conf 有值时 secret === confSecret，天然不会覆盖用户手工配置）
      if (secret !== confSecret) {
        this.aria2Manager.updateConfig({ secret })
        // 立即落盘：默认微任务合批会延迟到 spawn 之后，需确保 aria2 启动时读到含密钥的配置
        this.aria2Manager.flushConfig()
      }

      // settings 与最终密钥不一致（新生成 / 从 conf 回填）时同步应用设置（加密落盘）
      if (secret !== settingsSecret) {
        const currentSettings = getSettingsFresh()
        /**
         * 渲染层实际用「连接预设(connectionProfiles)」中的 secret 连接，而不是 settings.aria2.secret。
         * 因此密钥变更后必须让指向本机引擎的预设与之一致，否则前端会连不上本地引擎。
         * 仅处理"本机地址 + 当前端口"的预设（用户自建的远程预设一律不动）：
         * 空值补齐、旧值对齐，保证一轮启动后 conf / settings / 预设三者一致。
         * 判定口径与渲染层共用 src/shared/localEngine，避免两侧分叉。
         */
        const updatedProfiles = currentSettings.connectionProfiles?.map(p => {
          if (!p?.config) return p
          if (!isLocalEngineAddress(p.config.host, p.config.port, aria2Config.port)) return p
          if (p.config.secret === secret) return p
          return { ...p, config: { ...p.config, secret } }
        })

        const updatedSettings: AppSettings = {
          ...currentSettings,
          aria2: {
            ...currentSettings.aria2,
            host: 'localhost',
            port: aria2Config.port,
            protocol: 'http',
            path: '/jsonrpc',
            secret,
            // 仅"本次由应用生成"时置 true；从 conf 回填时保持用户原有标记语义
            secretAutogenerated: secretGenerated ? true : aria2Settings.secretAutogenerated
          }
        }
        // 仅在确有预设被同步时写该字段：避免在没有预设的 store 中写入显式 undefined 键，
        // 干扰渲染层 mergeWithDefaults 对默认预设的回退
        if (updatedProfiles) {
          updatedSettings.connectionProfiles = updatedProfiles
        }
        // 写入口统一走 settingsAccessor：它负责加密落盘并同步刷新缓存（写与失效原子化）
        saveSettings(updatedSettings)
      }

      /**
       * 注入优雅关闭钩子：所有停止/重启路径（手动停止、配置变更触发的自动重启、退出应用）
       * 都先经 RPC 让 aria2 落盘，再退出进程——Windows 上直接发信号是强杀（TerminateProcess），
       * 不会给 aria2 保存会话的机会。
       *
       * 分两步而不是只调 aria2.shutdown：
       * aria2 收到 shutdown 后会**立即断开连接并退出**，客户端往往收不到响应而判为失败
       * （连接被重置 / 等待超时）；一旦判为失败，stop() 会回退为 SIGTERM 强杀，会话就再也保存不下来了。
       * 会话没保存的后果很具体：下次启动按 `input-file` + `continue=true` 恢复未完成任务，
       * 再次完成后**又触发一次"下载完成"通知与动作**（用户看到的是"重启后又通知一遍、又退出一遍"）。
       * 因此先显式 saveSession 落盘，再请求关闭——这样会话是否保住就与 shutdown 的响应无关了。
       */
      this.aria2Manager.setGracefulShutdown(async (runningRpc) => {
        // 与运行中的引擎通信一律用它**启动时**的端口/密钥：改过端口/密钥之后设置里已是新值，
        // 但旧进程要到随后的自动重启才换掉；按新值发，保存与关闭都会落空，进程管理器只能回退成强杀。
        const rpc = runningRpc ?? this.getEngineRpc()
        // 第一步：显式保存会话（幂等；这是会正常返回的普通 RPC，比 shutdown 可靠）。
        // 瞬时失败会自动重试一次，详见 saveSessionWithRetry。
        const saveStartedAt = Date.now()
        const save = await this.saveSessionWithRetry(2000, rpc)
        const saveElapsed = Date.now() - saveStartedAt

        if (save.ok) {
          logger.info(`已保存 aria2 会话（RPC 耗时 ${saveElapsed}ms）`)
        } else if (save.nothingToSave) {
          // 当前没有会被会话保留下来的任务 → 这次失败不会丢任何东西。
          // 这里按 info 记账：原先一律 warn「本次退出可能丢失未完成任务」，
          // 在根本没有任务时是虚假警报，用户会白担心（也无法据此判断是否真丢了东西）。
          logger.info(`保存 aria2 会话失败（耗时 ${saveElapsed}ms），但当前没有未完成任务，无需保存：`, save.error)
        } else {
          // 保存失败不阻断关闭流程，但必须留痕：这意味着本次退出会丢掉未完成的任务进度
          logger.warn(
            `保存 aria2 会话失败（耗时 ${saveElapsed}ms），本次退出可能丢失未完成任务：`,
            save.error
          )
        }

        // 第二步：请求 aria2 关闭（会话此时已落盘）
        const { port, secret } = rpc
        const shutdownStartedAt = Date.now()
        try {
          await callAria2Rpc({ port, secret, method: 'aria2.shutdown', timeoutMs: 3000 })
          logger.info(`已请求 aria2 关闭（RPC 耗时 ${Date.now() - shutdownStartedAt}ms）`)
        } catch (error) {
          logger.warn(`请求 aria2 关闭失败（耗时 ${Date.now() - shutdownStartedAt}ms）：`, error)
          throw error
        }
      })

      if (aria2Config.autoStart) {
        // 启动前处理遗留引擎：认本机密钥的残留实例会被要求退出并等待端口释放；
        // 别的程序占用则提前给出明确错误，避免新进程反复启动失败。
        await this.prepareForManagedStart()

        const success = await this.aria2Manager.start()
        logger.info(`Aria2 自动启动结果: ${success}`)
        if (!success) {
          // 附带 aria2 stderr，让错误弹窗能展示 aria2 自身的报错（端口占用/坏配置/杀软拦截等）
          const stderr = this.aria2Manager.getLastStderr()
          throw new Error(stderr
            ? engineError('engine.startFailedWithOutput', { detail: stderr })
            : engineError('engine.startFailed'))
        }
      }
    } catch (error) {
      logger.error('初始化 Aria2 管理器失败:', error)
      // 向上抛出，让 AppLifecycle 显示用户友好的错误对话框
      throw error
    }
  }

  /**
   * 下载目录可用性预检：能创建/已存在且可写才返回 true。
   *
   * 为什么放在这里（而不是完全交给 aria2）：盘符写错或权限不足时，aria2 只会在启动阶段
   * 用一句 stderr 失败，用户很难把"引擎起不来"和"刚改的下载目录"联系起来；
   * 就地预检可以立刻给出可行动的提示（前端按 `invalid_download_dir` 错误码展示）。
   */
  private ensureDirectoryUsable(dir: string): boolean {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
        logger.info(`已创建下载目录: ${dir}`)
      }
      // 只读目录/无权限时 mkdir 可能成功（已存在）但要到写入时才暴露，这里显式探一次
      fs.accessSync(dir, fs.constants.W_OK)
      return true
    } catch (error) {
      logger.warn(`下载目录不可用: ${dir}`, error)
      return false
    }
  }

  /**
   * 从设置中读取当前 RPC 连接参数。
   * 走**直读**：该密钥直接用于 RPC 鉴权，拿到过期密钥会导致连接失败。
   */
  private getRpcSettings(): { port: number; secret: string } {
    const settings = getSettingsFresh()
    const aria2Settings = settings.aria2 || {}
    return {
      port: Number(aria2Settings.port) || 6800,
      secret: String(aria2Settings.secret || '')
    }
  }

  public getManager(): Aria2ProcessManager | null {
    return this.aria2Manager
  }

  /**
   * 与"运行中的引擎"通信应当使用的 RPC 端口/密钥。
   *
   * 以进程管理器记录的"该进程启动时实际监听的端口/密钥"为准：改端口/密钥后设置里已经是新值，
   * 但旧进程要到 1.5 秒后的自动重启才换掉。这段窗口里保存会话、请求关闭必须按旧值发给旧进程，
   * 否则请求落空，stop() 会回退成进程信号关闭（Windows 上即强杀、会话不保存）。
   * 引擎没在运行（或尚未记录到启动配置）时退回设置里的当前值。
   */
  private getEngineRpc(): { port: number; secret: string } {
    return this.aria2Manager?.getRunningRpc() ?? this.getRpcSettings()
  }

  /**
   * 把导入的 settings 落到引擎侧（aria2.conf + connectionProfiles）。
   *
   * 为什么必须单独做一次：settings-import 过去只写 electron-store，aria2.conf 里仍是旧端口/
   * 旧密钥、连接预设里也仍是旧端口 —— 用户看到的是"导入成功，但引擎行为一点没变"，
   * 而界面上显示的连接参数又已经变了，于是连接直接失效（最典型的：导入后连不上引擎）。
   *
   * 分工：settings 的合并/脱敏由 utils/settingsSync 完成（纯函数、可单测），
   * 这里只负责"把结论落到引擎与配置文件"，并返回是否需要重启才能生效。
   *
   * @returns requiresRestart 是否需要重启引擎；changed 实际写进配置的字段名
   */
  public async applyImportedSettings(settings: AppSettings): Promise<{ requiresRestart: boolean; changed: string[] }> {
    const imported = extractImportedEngineSettings(settings)
    const changed: string[] = []
    if (Object.keys(imported).length === 0) return { requiresRestart: false, changed }

    const manager = this.aria2Manager
    if (!manager) {
      // 引擎从未初始化（导入发生在启动早期/初始化失败后）：只落 settings，重启后自然生效
      logger.info('[Aria2Controller] 导入设置时引擎尚未初始化，跳过配置落盘')
      return { requiresRestart: false, changed }
    }

    const current = manager.getConfig()
    const updates: Partial<Aria2ProcessConfig> = {}
    const portChanged = imported.port !== undefined && imported.port !== current.port
    if (imported.port !== undefined && portChanged) {
      updates.port = imported.port
      changed.push('port')
    }
    if (imported.secret !== undefined && imported.secret !== current.secret) {
      updates.secret = imported.secret
      changed.push('secret')
    }
    if (imported.downloadDir !== undefined && imported.downloadDir !== current.downloadDir) {
      updates.downloadDir = imported.downloadDir
      changed.push('downloadDir')
    }
    for (const key of ['enableRpc', 'rpcAllowOriginAll', 'rpcListenAll', 'rpcSecure'] as const) {
      const value = imported[key]
      if (value !== undefined && value !== current[key]) {
        updates[key] = value
        changed.push(key)
      }
    }

    if (changed.length === 0) return { requiresRestart: false, changed }

    try {
      // updateConfig 会落 aria2.conf，并在引擎运行时自动安排一次重启
      manager.updateConfig(updates)
      manager.flushConfig()
    } catch (error) {
      logger.error('[Aria2Controller] 导入设置写入引擎配置失败:', error)
      return { requiresRestart: true, changed }
    }

    // 引擎没在跑：配置已经写进文件，下次启动生效，无需打扰用户
    if (!manager.isRunning()) {
      logger.info('[Aria2Controller] 导入设置已写入 aria2.conf（引擎未运行，下次启动生效）', changed)
      return { requiresRestart: false, changed }
    }

    // 引擎在跑：updateConfig 只在"需要重启的字段"变化时自动重启。端口/密钥变化后
    // 界面里的连接参数必须跟着换，否则重启完成的瞬间渲染层还在用旧端口连（连接失败）。
    if (portChanged || updates.secret !== undefined) {
      this.syncConnectionProfilesAfterImport(settings, current.port)
    }

    logger.info('[Aria2Controller] 导入设置已同步到引擎配置，等待自动重启生效', changed)
    this.pendingEngineRestartNotice = true
    return { requiresRestart: true, changed }
  }

  /** 引擎参数变化后，把本机引擎对应的连接预设改成同一组参数（否则导入后界面连不上） */
  private syncConnectionProfilesAfterImport(settings: AppSettings, oldPort: number): void {
    const currentSettings = getSettingsFresh()
    const nextPort = Number(settings.aria2?.port) || oldPort
    const nextSecret = String(settings.aria2?.secret ?? '')
    const profiles = currentSettings.connectionProfiles
    if (!profiles || profiles.length === 0) return

    let touched = false
    const updatedProfiles = profiles.map((profile) => {
      if (!profile?.config) return profile
      if (!isLocalEngineAddress(profile.config.host, profile.config.port, oldPort)) return profile
      touched = true
      return { ...profile, config: { ...profile.config, port: nextPort, secret: nextSecret } }
    })
    if (!touched) return

    saveSettings({ ...currentSettings, connectionProfiles: updatedProfiles })
    logger.info('[Aria2Controller] 导入设置后已同步本机连接预设的端口/密钥')
  }

  /** 取出并清除"导入后需要重启引擎"的待投递标记（由 main.ts 在渲染层就绪时调用） */
  public consumeEngineRestartNotice(): boolean {
    const pending = this.pendingEngineRestartNotice
    this.pendingEngineRestartNotice = false
    return pending
  }

  /**
   * 通过 RPC 让 aria2 立即把会话落盘（幂等）。成功返回 `{success:true}`，失败返回原因但不抛错。
   *
   * 供两处复用：
   * - `aria2-save-session` 通道（渲染层主动保存）；
   * - 「重启更新」这类**会跳过 before-quit** 的退出路径 —— `app.exit()` 不触发优雅关闭，
   *   不补这一刀的话未完成任务会从下次启动的恢复列表里消失（不是重新下载，而是不再出现）。
   *
   * @param timeoutMs 超时。默认 10s（会话文件可能较大，沿用既有实现）；
   *                  "退出前抢救"类调用可传更小的值，避免把退出流程拖太久。
   */
  public async saveSession(timeoutMs = 10000): Promise<{ success: boolean; error?: string }> {
    const result = await this.saveSessionWithRetry(timeoutMs)
    return result.ok ? { success: true } : { success: false, error: String(result.error) }
  }

  /**
   * 保存会话，失败时重试一次。
   *
   * 为什么要重试：`Failed to serialize session` 有两类成因——一类是**瞬时**的
   * （会话文件正被另一个实例的引擎占用、杀软短暂扫描），十几毫秒的失败重试一次通常就过去了；
   * 另一类是密钥不匹配（Unauthorized），重试只会再错一次、还白等一个超时，因此直接放弃。
   *
   * 重试后仍失败时顺带查一次任务数：没有任何未完成任务时这次失败不丢任何东西，
   * 调用方据此把日志降级为 info（避免"可能丢失未完成任务"的虚假警报）。
   */
  private async saveSessionWithRetry(
    timeoutMs: number,
    rpc?: { port: number; secret: string }
  ): Promise<{ ok: boolean; error?: unknown; nothingToSave: boolean }> {
    // 未显式指定时按"运行中引擎"的端口/密钥（见 getEngineRpc），而不是设置里的当前值
    const { port, secret } = rpc ?? this.getEngineRpc()
    let lastError: unknown

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await callAria2Rpc({ port, secret, method: 'aria2.saveSession', timeoutMs })
        return { ok: true, nothingToSave: false }
      } catch (error) {
        lastError = error
        if (/Unauthorized/i.test(String(error))) break
        if (attempt === 1) {
          logger.warn('保存 aria2 会话失败，100ms 后重试一次：', error)
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    }

    return { ok: false, error: lastError, nothingToSave: await this.hasNoPendingTasks(port, secret) }
  }

  /**
   * 当前是否没有"会被会话文件保留下来的任务"（活跃 + 等待队列；暂停的任务也在等待队列里）。
   *
   * 用途：保存会话失败时区分"确实要丢东西"与"本来就没东西可存"。
   * 查询失败时按"有任务"处理——保守：宁可多告警一次，也不能把可能存在的任务说成没有。
   */
  private async hasNoPendingTasks(port: number, secret: string): Promise<boolean> {
    try {
      const stat = (await callAria2Rpc({
        port,
        secret,
        method: 'aria2.getGlobalStat',
        timeoutMs: 1500
      })) as { numActive?: string; numWaiting?: string } | undefined
      const pending = Number(stat?.numActive ?? '1') + Number(stat?.numWaiting ?? '1')
      return pending === 0
    } catch {
      return false
    }
  }

  /**
   * 托管引擎启动前的统一准备：探测 RPC 端口并处理遗留实例。
   *
   * 为什么需要它：残留实例（上次没退干净）或别的 aria2 客户端占着端口时，直接 start 的表现是
   * "新引擎绑定端口失败 → 异常退出 → 3 秒后重启"的一串日志，用户看不出真正原因；
   * 更糟的是应用随后的 RPC 会打到那个外来引擎上——于是留下"保存会话 Unauthorized +
   * 请求关闭失败"这类查不出所以然的记录。对认本机密钥的遗留 aria2（典型是更新/崩溃后残留），
   * 这里主动 shutdown/forceShutdown 并等端口释放，实现"新实例接管"；认不出本机密钥或
   * 根本不是 aria2 的端口占用则给出明确错误，而不是让新进程反复撞墙。
   */
  public async prepareForManagedStart(): Promise<void> {
    // 本应用自己的引擎已经在跑（例如用户重复点击启动）：无需也不应把它当成"遗留实例"杀掉
    if (this.aria2Manager?.isRunning()) return
    const { port, secret } = this.getRpcSettings()
    await this.reclaimLeftoverEngineOnPort(port, secret)
  }

  private async reclaimLeftoverEngineOnPort(port: number, secret: string): Promise<void> {
    let probeError: unknown
    try {
      await callAria2Rpc({ port, secret, method: 'aria2.getVersion', timeoutMs: 1200 })
    } catch (error) {
      probeError = error
    }

    // 分类见 aria2Rpc.classifyRpcPortProbe（纯函数，每种输入都有用例钉死）
    switch (classifyRpcPortProbe(probeError)) {
      case 'aria2-with-our-secret': {
        logger.warn(
          `RPC 端口 ${port} 上已有引擎在运行且认可本机密钥：判定为上次未完全退出的遗留实例，` +
            '正在请求其退出以便本次启动接管端口。'
        )
        try {
          await callAria2Rpc({ port, secret, method: 'aria2.shutdown', timeoutMs: 2000 })
        } catch (error) {
          logger.warn('[Aria2Controller] 遗留引擎 shutdown 请求失败，稍后尝试 forceShutdown:', error)
        }
        let released = await waitForPortRelease(port, 3000)
        if (!released) {
          logger.warn(`[Aria2Controller] 遗留引擎在 3s 内未释放端口 ${port}，尝试 aria2.forceShutdown`)
          try {
            await callAria2Rpc({ port, secret, method: 'aria2.forceShutdown', timeoutMs: 2000 })
          } catch (error) {
            logger.warn('[Aria2Controller] 遗留引擎 forceShutdown 请求失败:', error)
          }
          released = await waitForPortRelease(port, 2000)
        }
        if (!released) {
          throw new Error(engineError('engine.leftoverNotExited', { port }))
        }
        logger.info(`[Aria2Controller] 已结束遗留 aria2 实例并释放 RPC 端口 ${port}`)
        break
      }
      case 'aria2-with-other-secret':
        throw new Error(engineError('engine.portOccupiedOtherAria2', { port }))
      case 'non-aria2-service':
        throw new Error(engineError('engine.portNonAria2', { port }))
      case 'unknown':
        // 有服务在监听但没正常应答（超时等）：不下结论，但留痕——否则现场只剩一片安静
        logger.warn(`启动前探测 RPC 端口 ${port} 未得到确定结果（端口上可能有服务但未正常应答）：`, probeError)
        break
      case 'free':
        break // 端口空闲：正常启动路径，不记录
    }
  }

  /**
   * 请求 aria2 关闭，但**不等待进程退出**（fire-and-forget）。
   *
   * 专用于"应用即将立即退出"的场景——目前是「重启更新」：它走 `app.exit(0)`，不触发 before-quit，
   * 而 Windows 上父进程退出不会回收子进程（且 `detached: false` 也不提供该语义），
   * 不主动停的话 **aria2 会成为孤儿进程继续占着 RPC 端口**，导致更新后的新版本启动引擎失败。
   *
   * 与 `setGracefulShutdown` 的钩子区别：那里要等进程退出（保证会话落盘、避免端口冲突），
   * 这里只把请求发出去——aria2 收到 shutdown 后会自行保存会话并退出，
   * 因此不拖慢退出流程，也不会与 NSIS 安装程序互等。
   */
  public requestShutdown(): void {
    // 置位后退出兜底不再强杀：aria2 收到 shutdown 会自行保存会话并退出，强杀会截断会话文件
    this.shutdownRequested = true
    // 按运行中引擎实际监听的端口/密钥发请求（改过端口后设置里可能已是新值）
    const { port, secret } = this.getEngineRpc()
    void callAria2Rpc({ port, secret, method: 'aria2.shutdown', timeoutMs: 3000 })
      .then(() => logger.info('已请求 aria2 关闭（不等进程退出，用于立即退出场景）'))
      .catch((error) => {
        logger.warn('请求 aria2 关闭失败，aria2 可能残留并占用 RPC 端口：', error)
      })
  }

  /**
   * 请求关闭 aria2 并等待进程退出、RPC 端口释放（用于「重启更新」）。
   *
   * 与 requestShutdown 的区别：这里必须等旧引擎真正退出，否则 NSIS 安装程序启动后，
   * 旧 aria2 仍占着 RPC 端口，更新后的新版本启动引擎会失败。Aria2ProcessManager.stop()
   * 内部可能等待较久（优雅关闭 + 超时），因此 EngineShutdownService 会并发轮询，
   * 超过 maxWaitMs 后强制结束进程树（taskkill /T /F），再确认端口释放。
   */
  public async requestShutdownAndWait(
    maxWaitMs: number = DEFAULT_ENGINE_SHUTDOWN_MAX_WAIT_MS
  ): Promise<EngineShutdownResult> {
    const manager = this.aria2Manager
    if (!manager) {
      return { success: true, forced: false, timedOut: false, processExited: true, portReleased: true, waitedMs: 0 }
    }
    // 等的是旧引擎**实际占用**的端口：改过端口后设置里已是新值，按新端口等不到旧引擎释放
    const { port } = this.getEngineRpc()
    const service = new EngineShutdownService({
      getProcessManager: () => manager,
      getPort: () => port,
      logger
    })
    return await service.requestShutdownAndWait(maxWaitMs)
  }

  /**
   * 安装程序启动失败后的兜底：把刚停掉的下载引擎重新拉起来，避免用户停留在
   * 「既没装上更新、下载引擎也没了」的状态。返回是否成功启动。
   */
  public async restartEngine(): Promise<{ success: boolean; error?: string }> {
    if (!this.aria2Manager) {
      await this.initialize()
      if (!this.aria2Manager) {
        const error = engineError('engine.managerUninitialized')
        logger.error('[Aria2Controller] 重启引擎失败：' + error)
        return { success: false, error }
      }
    }
    if (this.aria2Manager.isRunning()) return { success: true }
    // EngineShutdownService 超时强杀后，manager.stop() 可能仍在退出等待链里。
    // stop() 会复用进行中的 Promise：先 join，避免紧接着的 start() 因 isStopping 直接返回 false。
    try {
      await this.aria2Manager.stop()
    } catch (error) {
      logger.warn('[Aria2Controller] 重启引擎前等待旧进程停止失败，继续尝试启动:', error)
    }
    this.aria2Manager.resetRestartCounter()
    let started = false
    try {
      started = await this.aria2Manager.start()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error('[Aria2Controller] 安装程序启动失败后重启引擎异常:', message)
      return { success: false, error: message }
    }
    if (!started) {
      const error = this.aria2Manager.getLastStderr() || engineError('engine.startFailed')
      logger.error('[Aria2Controller] 安装程序启动失败后重启引擎失败:', error)
      return { success: false, error }
    }
    logger.info('[Aria2Controller] 安装程序启动失败，已重新启动下载引擎')
    return { success: true }
  }

  /**
   * 将最新 Tracker 列表写入 aria2 配置文件（bt-tracker），供重启后生效。
   * 尝试通过 RPC 立即应用到运行中的 aria2，失败不影响写配置（下次重启生效）。
   */
  public applyTrackerList(csv: string): { success: boolean; error?: string } {
    const active = getActiveRpcConfig()
    try {
      // 远程连接：只对远端引擎下发运行时选项，绝不能改写本机 aria2.conf
      if (!active.isLocal) {
        void callAria2Rpc({ ...activeRpcOptions(), method: 'aria2.changeGlobalOption', params: [{ 'bt-tracker': csv }] })
          .catch((error) => logger.warn('[Aria2Controller] 远程 Tracker 下发失败:', error))
        return { success: true }
      }
      if (!this.aria2Manager) return { success: false, error: engineError('engine.managerUninitialized') }
      this.aria2Manager.saveGlobalOptionsToConfig({ 'bt-tracker': csv })
      // 尽力立即生效：bt-tracker 为运行时可变全局选项，失败时配置已持久化、重启后仍有效
      // 下发对象是运行中的引擎，按它启动时的端口/密钥发送（见 getEngineRpc）
      const { port, secret } = this.getEngineRpc()
      void callAria2Rpc({ port, secret, method: 'aria2.changeGlobalOption', params: [{ 'bt-tracker': csv }] })
        .catch(() => {})
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** @returns 是否确认 aria2 已停止（false = 未能确认退出，交由退出兜底回收） */
  public async stop(): Promise<boolean> {
    if (this.aria2Manager && this.aria2Manager.isRunning()) {
      // stop 内部会先执行注入的 RPC 优雅关闭（保存会话），失败时回退信号关闭
      const stopped = await this.aria2Manager.stop()
      if (!stopped) {
        logger.warn('[Aria2Controller] 未能确认 aria2 进程退出，将由退出兜底回收')
      }
      return stopped
    }
    return true
  }

  /**
   * 订阅「引擎启动成功」事件（每次 spawn 成功后触发，含崩溃后的自动重启）。
   * 回调里只做运行期状态的重新下发，不要在里面等待引擎就绪 —— 此时已经就绪。
   */
  public setEngineStartedListener(listener: (() => void) | null): void {
    this.engineStartedListener = listener
    this.aria2Manager?.setEngineStartedListener(listener)
  }

  /**
   * 订阅「引擎意外退出」事件（仅在会触发自动重启的崩溃路径上触发）。
   * 管理器是懒创建的，所以先暂存，创建时再挂上。
   */
  public setEngineCrashListener(listener: ((retryCount: number) => void) | null): void {
    this.engineCrashListener = listener
    this.aria2Manager?.setEngineCrashListener(listener)
  }

  /**
   * 订阅「引擎放弃自动重启」事件（连续重启失败达到上限后触发一次）。
   * 与崩溃事件一样，管理器懒创建，先暂存、创建时再挂上。
   */
  public setEngineGaveUpListener(listener: ((attempts: number) => void) | null): void {
    this.engineGaveUpListener = listener
    this.aria2Manager?.setEngineGaveUpListener(listener)
  }

  /**
   * 引擎进程状态（供浏览器扩展本地接口等非 IPC 消费者使用）。
   * 口径与 `aria2-status` 通道一致，只取必要字段：本地接口不需要配置文件、资源信息等内部细节。
   */
  public getProcessInfo(): { isRunning: boolean; pid?: number } {
    if (!this.aria2Manager) return { isRunning: false }
    const info = this.aria2Manager.getProcessInfo()
    return { isRunning: info.isRunning, pid: info.pid }
  }

  public registerIpcHandlers() {
    // 统一经 ipcSecurity 的工厂注册：来源校验由工厂在结构上保证，
    // failureValue 逐一对应迁移前的失败形态（渲染层依赖这些语义）
    registerSecureHandler('aria2-start', async () => {
      if (!this.aria2Manager) await this.initialize()
      if (!this.aria2Manager) return { success: false, error: engineError('engine.managerUninitialized') }
      try {
        await this.prepareForManagedStart()
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) }
      }
      // 用户手动启动代表"重新授权重试"：崩溃回环放弃后，计数不清零会让引擎
      // 再崩一次就立刻再次放弃。
      this.aria2Manager.resetRestartCounter()
      const ok = await this.aria2Manager.start()
      // 失败时附带 aria2 stderr，便于设置页展示具体原因
      return { success: ok, error: ok ? undefined : (this.aria2Manager.getLastStderr() || engineError('engine.startFailed')) }
    }, { getMainWindow: this.windowRef })

    registerSecureHandler('aria2-stop', async () => {
      if (!this.aria2Manager) return { success: true }
      // 如实回报：未能确认退出时不能让用户以为已经停了（进程可能还占着 RPC 端口）
      const stopped = await this.stop()
      return { success: stopped, error: stopped ? undefined : engineError('engine.portNotReleased') }
    }, { getMainWindow: this.windowRef })

    registerSecureHandler('aria2-restart', async () => {
      if (!this.aria2Manager) await this.initialize()
      if (!this.aria2Manager) return { success: false, error: engineError('engine.managerUninitialized') }
      return { success: await this.aria2Manager.restart() }
    }, { getMainWindow: this.windowRef })

    // 失败态为 {isRunning:false,error}，不属于成功返回类型、也非标准 Unauthorized 形态，
    // 故显式标注返回类型（这也是唯一需要标注的通道）
    registerSecureHandler('aria2-status', (): ReturnType<Aria2ProcessManager['getProcessInfo']> | { isRunning: false; error: string } => {
      if (!this.aria2Manager) return { isRunning: false, error: 'Not initialized' }
      return this.aria2Manager.getProcessInfo()
    }, { getMainWindow: this.windowRef, failureValue: { isRunning: false, error: 'Unauthorized' } })

    registerSecureHandler('aria2-save-session', async () => await this.saveSession(), {
      getMainWindow: this.windowRef
    })

    registerSecureHandler('aria2-save-global-options', (event, options: Record<string, string | number | null>) => {
      if (!this.aria2Manager) return { success: false, error: engineError('engine.managerUninitialized') }
      const rawOptions = options && typeof options === 'object' ? options : {}
      const has = (key: string) => Object.prototype.hasOwnProperty.call(rawOptions, key)
      const toBoolean = (value: unknown): boolean => String(value).toLowerCase() === 'true' || value === 1

      // RPC 启动项同时进入管理器内存配置：仅写文件而不更新内存时，
      // 自动重启仍会使用旧端口/旧密钥等待就绪，表现为"改完端口就连不上"。
      const rpcConfig: Partial<Aria2ProcessConfig> = {}
      if (has('rpc-listen-port')) {
        const port = Number(rawOptions['rpc-listen-port'])
        if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
          return { success: false, code: 'invalid_port', error: `Invalid port: ${String(rawOptions['rpc-listen-port'])}` }
        }
        rpcConfig.port = port
      }
      if (has('rpc-secret')) rpcConfig.secret = String(rawOptions['rpc-secret'] ?? '')
      if (has('enable-rpc')) rpcConfig.enableRpc = toBoolean(rawOptions['enable-rpc'])
      if (has('rpc-allow-origin-all')) rpcConfig.rpcAllowOriginAll = toBoolean(rawOptions['rpc-allow-origin-all'])
      if (has('rpc-listen-all')) rpcConfig.rpcListenAll = toBoolean(rawOptions['rpc-listen-all'])
      if (has('rpc-secure')) rpcConfig.rpcSecure = toBoolean(rawOptions['rpc-secure'])

      try {
        if (Object.keys(rpcConfig).length > 0) {
          this.aria2Manager.updateConfig(rpcConfig)
        }
        this.aria2Manager.saveGlobalOptionsToConfig(rawOptions)

        // settings 与连接预设必须跟 conf 同步：否则当前会话看似保存成功，
        // 应用重启后前端仍拿旧端口/旧密钥连接，直接连不上内置引擎。
        if (Object.keys(rpcConfig).length > 0) {
          const currentSettings = getSettingsFresh()
          const oldPort = Number(currentSettings.aria2?.port) || 6800
          const nextPort = rpcConfig.port ?? oldPort
          const previousSecret = String(currentSettings.aria2?.secret || '')
          const nextSecret = rpcConfig.secret !== undefined ? rpcConfig.secret : previousSecret
          const updatedProfiles = currentSettings.connectionProfiles?.map(profile => {
            if (!profile?.config) return profile
            if (!isLocalEngineAddress(profile.config.host, profile.config.port, oldPort)) return profile
            return {
              ...profile,
              config: {
                ...profile.config,
                port: nextPort,
                ...(rpcConfig.secret !== undefined ? { secret: nextSecret } : {})
              }
            }
          })
          const updatedSettings: AppSettings = {
            ...currentSettings,
            aria2: {
              ...currentSettings.aria2,
              host: 'localhost',
              port: nextPort,
              secret: nextSecret,
              protocol: 'http',
              path: '/jsonrpc',
              ...(rpcConfig.enableRpc !== undefined ? { enableRpc: rpcConfig.enableRpc } : {}),
              ...(rpcConfig.rpcAllowOriginAll !== undefined ? { rpcAllowOriginAll: rpcConfig.rpcAllowOriginAll } : {}),
              ...(rpcConfig.rpcListenAll !== undefined ? { rpcListenAll: rpcConfig.rpcListenAll } : {}),
              ...(rpcConfig.rpcSecure !== undefined ? { rpcSecure: rpcConfig.rpcSecure } : {}),
              ...(rpcConfig.secret !== undefined
                ? { secretAutogenerated: rpcConfig.secret === previousSecret ? currentSettings.aria2?.secretAutogenerated : false }
                : {})
            },
            ...(updatedProfiles ? { connectionProfiles: updatedProfiles } : {})
          }
          saveSettings(updatedSettings)
        }
        return { success: true }
      } catch (e) {
        return { success: false, error: String(e) }
      }
    }, { getMainWindow: this.windowRef })

    registerSecureHandler('aria2-update-config', async (event, config: Aria2UpdateConfig) => {
      if (!this.aria2Manager) await this.initialize()
      if (!this.aria2Manager) {
        return { success: false, code: 'not_initialized', error: engineError('engine.managerUninitialized') }
      }

      // 入参规范化与校验，防止异常类型写入 store / 配置文件。
      // 失败一律带**稳定错误码**：渲染层按 code 分支展示提示，而不是匹配这里的文案——
      // 否则改一次中文文案、或做英文界面，前端的提示分支就会静默失效（已发生过）。
      const port = Number(config?.port)
      if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
        return { success: false, code: 'invalid_port', error: `Invalid port: ${config?.port}` }
      }
      const downloadDir = String(config?.downloadDir ?? '')
      // downloadDir 提供时必须为绝对路径，防止写入非法路径导致 aria2 启动失败；
      // 为空时保持原行为（由上游回退到默认下载目录）
      if (downloadDir && !path.isAbsolute(downloadDir)) {
        return { success: false, code: 'invalid_download_dir', error: 'Invalid downloadDir: must be an absolute path' }
      }
      // 目录可用性预检：aria2 自己也会建目录，但盘符写错/无写权限时它只会在启动阶段
      // 以一句 stderr 失败，用户很难把"引擎起不来"和"刚改的目录"联系起来。
      // 这里就地尝试创建，失败即刻给出可行动的提示。
      if (downloadDir && !this.ensureDirectoryUsable(downloadDir)) {
        return { success: false, code: 'invalid_download_dir', error: `Unusable downloadDir: ${downloadDir}` }
      }

      /**
       * 密钥清空意图判定：
       * 前端「连接预设尚未加载出密钥」时提交的 secret 为空，与用户"主动清空密钥"无法区分，
       * 若直接以空值落盘会静默关闭 RPC 访问保护（rpc-allow-origin-all 下浏览器可跨源调用）。
       * 因此仅当调用方显式声明 clearSecret 时才真正清空，否则保留原密钥。
       */
      // 直读：这是"读改写"路径，必须基于最新值计算，避免中间态或旧值影响判定
      const currentSettings = getSettingsFresh()
      const previousSecret = String(currentSettings.aria2?.secret || '')
      const incomingSecret = String(config?.secret ?? '')
      const clearSecret = config?.clearSecret === true
      const secret = incomingSecret || (clearSecret ? '' : previousSecret)

      const serializableConfig = {
        port,
        secret,
        downloadDir,
        enableRpc: config?.enableRpc === undefined ? true : Boolean(config.enableRpc),
        rpcAllowOriginAll: config?.rpcAllowOriginAll === undefined ? true : Boolean(config.rpcAllowOriginAll),
        autoStart: config?.autoStart === undefined ? true : Boolean(config.autoStart)
      }

      try {
        this.aria2Manager.updateConfig(serializableConfig)
      } catch (e) {
        // 配置文件写入失败时如实反馈，避免用户误以为保存成功
        const error = e instanceof Error ? e.message : String(e)
        logger.error('写入 aria2 配置失败:', error)
        return { success: false, code: 'config_write_failed', error: engineError('engine.configWriteFailed', { detail: error }) }
      }

      // 更新存储（显式标注 AppSettings 类型，避免对象字面量中的字面量类型被拓宽）
      // 仅当密钥值确实发生变化时才认为"用户显式管理了密钥"，
      // 避免表单里的密钥尚未加载（或与当前值相同）时误把自动生成能力永久关闭
      const secretChanged = secret !== previousSecret

      const updatedSettings: AppSettings = {
        ...currentSettings,
        aria2: {
          ...currentSettings.aria2,
          host: 'localhost',
          port: serializableConfig.port,
          protocol: 'http',
          secret,
          // 用户确实改动过密钥（含主动清空）：关闭自动生成，尊重显式选择；
          // 密钥未变则保持原标记不变
          secretAutogenerated: secretChanged
            ? false
            : currentSettings.aria2?.secretAutogenerated,
          path: '/jsonrpc',
          downloadDir: serializableConfig.downloadDir,
          autoStart: serializableConfig.autoStart
        }
      }
      // 写入口统一走 settingsAccessor：它负责加密落盘并同步刷新缓存（写与失效原子化）
      saveSettings(updatedSettings)
      if (!secret) {
        logger.warn('RPC secret 为空：rpc-allow-origin-all 下浏览器任意网页可跨源调用本机 RPC，建议设置密钥')
      }
      return { success: true }
    }, { getMainWindow: this.windowRef })
  }
}
