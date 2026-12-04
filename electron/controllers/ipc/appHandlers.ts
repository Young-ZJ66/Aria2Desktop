import { app, dialog, Notification, clipboard, session } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import { isSecretEncryptionAvailable } from '../../utils/secretCipher'
import { getSettingsFresh, saveSettings } from '../../utils/settingsAccessor'
import {
  applySettingsImport,
  buildSettingsExport,
  normalizeImportedEngineSettings
} from '../../utils/settingsSync'
import {
  sanitizeSettingsInput,
  sanitizeTaskSourcesInput,
  sanitizeWindowStateInput
} from '../../utils/ipcInputValidation'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { upnpService } from '../../services/upnpService'
import { webConsoleServer } from '../../services/webConsoleServer'
import { lookupPeerLocations } from '../../utils/ipGeo'
import { performRestartAndInstall } from '../../services/engineShutdownService'
import { getAutoLaunchEnabled, setAutoLaunchEnabled } from '../../services/autoLaunch'
import {
  ALLOWED_STORE_KEYS,
  PROXY_PROBE_URLS,
  notifyEngineRestartRequired,
  runSystemCommand,
  logger,
  type IpcHandlerContext
} from './shared'

/**
 * 应用类通道。
 *
 * 统一经 ipcSecurity 的工厂注册：来源校验由工厂在结构上保证，不再逐条手写
 * `if (!validateSender(event)) return ...`（迁移前的 45 处样板）。
 * `failureValue` 为校验失败时返回渲染层的值，逐一对应迁移前的形态——渲染层依赖这些语义，
 * 因此**不能**统一处理；省略即表示沿用默认的 `{success:false,error:'Unauthorized'}`。
 * 无额外入参的 handler 已去掉未使用的 event 形参。
 */
export function registerAppHandlers(ctx: IpcHandlerContext): void {
  ctx.handle('get-app-version', () => app.getVersion(), { getMainWindow: ctx.getMainWindow })

  // 浏览器扩展最近一次连接（版本 + 时间）：用于设置页提示"扩展是不是旧版"。
  // 扩展接口服务在本控制器之后构造，因此用 attach 注入取值器，而不是构造参数
  ctx.handle('get-extension-status', () => ({
    appVersion: app.getVersion(),
    connection: ctx.getExtensionConnection() ?? { version: null, lastSeenAt: null }
  }), { getMainWindow: ctx.getMainWindow })

  // 已配对扩展列表 / 撤销：设置页「浏览器扩展」卡片。扩展接口服务同样在本控制器之后构造，
  // 取值器由 main 注入（见 IpcController.attachExtensionApiServerProvider）。
  // 列表读取失败不能静默返回空数组：用户会以为没有已配对扩展、也就无从撤销——返回失败对象让渲染层提示。
  ctx.handle('extension-list-paired', async () => {
    const server = ctx.getExtensionApiServer()
    if (!server) return []
    try {
      return server.listPairedExtensions()
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 撤销某扩展的全部配对凭据，返回撤销条数（0 = 该扩展已没有配对记录 / 参数非法 / 撤销失败）
  ctx.handle<[unknown], Promise<number>>('extension-revoke', async (_event, extensionId: unknown): Promise<number> => {
    if (typeof extensionId !== 'string' || !extensionId.trim()) return 0
    try {
      return ctx.getExtensionApiServer()?.revokeExtension(extensionId) ?? 0
    } catch {
      return 0
    }
  }, { getMainWindow: ctx.getMainWindow, failureValue: 0 })

  // Headless Web 控制台状态（设置页展示地址/令牌/审计记录）
  ctx.handle('web-console-status', () => webConsoleServer.getStatus(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { running: false, port: 0, url: '', tls: false, token: '', tokensCount: 0, pairing: { code: '', expiresAt: 0 }, error: 'Unauthorized', audit: [] }
  })
  ctx.handle('lookup-peer-locations', async (_event, ips: unknown) => {
    if (!Array.isArray(ips) || ips.length > 100) return {}
    const sanitized = ips.filter((ip): ip is string => typeof ip === 'string' && /^[0-9a-fA-F:.]{2,45}$/.test(ip))
    return await lookupPeerLocations(sanitized)
  }, { getMainWindow: ctx.getMainWindow, failureValue: {} })

  ctx.handle('web-console-restart', async () => {
    const result = await webConsoleServer.apply()
    return { ...webConsoleServer.getStatus(), ...result }
  }, { getMainWindow: ctx.getMainWindow })

  // 首次配对一次性码（D-14）：设置页生成后展示给用户，在另一台设备上换会话
  ctx.handle('web-console-pairing-code', () => webConsoleServer.createPairingCode(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { code: '', expiresAt: 0 }
  })

  // 设置导出：默认脱敏（可贴给他人排查），includeSecrets 时带真实密钥（等同凭据，渲染层需提示）
  ctx.handle('settings-export', (_event, options?: { includeSecrets?: boolean }) => {
    try {
      const includeSecrets = options?.includeSecrets === true
      const data = buildSettingsExport(getSettingsFresh(), app.getVersion(), includeSecrets)
      return { success: true, data }
    } catch (e) {
      logger.error('settings-export failed:', e)
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow, failureValue: { success: false, error: 'Unauthorized' } })

  // 设置导入：dryRun 只返回合并报告不落盘；落盘走与 set-store-value 相同的 saveSettings 路径，
  // 保存后由 ConfigWatcher 监听 store 变更自动广播 config:changed，此处无需手动广播。
  //
  // 但 settings 只是"界面上的设置"：引擎真正读的是 aria2.conf。过去只写 settings 导致
  // 导入后引擎仍用旧端口/旧密钥（连不上、行为没变），必须再同步一次引擎侧配置与连接预设。
  ctx.handle('settings-import', async (_event, data: unknown, options?: { dryRun?: boolean }) => {
    try {
      const result = applySettingsImport(getSettingsFresh(), data)
      if (!result.ok) return { success: false, error: result.error }
      if (options?.dryRun === true) return { success: true, report: result.report }

      // 导入文件来自外部，端口可能是字符串/越界值、下载目录可能是空串。
      // 这些值会直接写进 aria2.conf，脏值等于把引擎弄成起不来的状态，先规范化再落盘。
      const normalized = normalizeImportedEngineSettings(result.next)
      if (normalized.normalized.length > 0) {
        logger.warn('[Settings] 导入数据中的引擎配置已规范化:', normalized.normalized.join(','))
      }

      saveSettings(normalized.next)
      logger.info('[Settings] 配置导入已应用')

      // 引擎侧同步：落 aria2.conf、必要时同步本机连接预设，并告知是否需要重启引擎
      const engine = await ctx.aria2Controller.applyImportedSettings(normalized.next)
      if (engine.changed.length > 0) {
        logger.info('[Settings] 导入的引擎配置已写入 aria2.conf:', engine.changed.join(','))
      }
      if (engine.requiresRestart) {
        notifyEngineRestartRequired(ctx)
      }

      // 与 set-store-value 保持一致：端口/UPnP 相关设置变化后重新协商映射
      void upnpService.reconcile()
      return { success: true, report: result.report }
    } catch (e) {
      logger.error('settings-import failed:', e)
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow, failureValue: { success: false, error: 'Unauthorized' } })

  // 应用默认下载目录（Windows 系统"下载"文件夹）
  ctx.handle('get-default-download-dir', () => ({
    success: true,
    path: app.getPath('downloads').replace(/\\/g, '/')
  }), { getMainWindow: ctx.getMainWindow })

  // 开机自启：查询当前状态（Windows/macOS 走系统登录项，Linux 查 XDG autostart 文件）
  ctx.handle('get-auto-launch', () => {
    try {
      return { success: true, enabled: getAutoLaunchEnabled() }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 开机自启：设置启用/禁用（三平台，见 services/autoLaunch 的说明）
  ctx.handle('set-auto-launch', (event, enabled: boolean) => {
    try {
      setAutoLaunchEnabled(!!enabled)
      // 回报真实状态：写入可能被系统策略拦下，避免"显示已开启但实际没生效"
      return { success: true, enabled: getAutoLaunchEnabled() }
    } catch (e) {
      logger.warn('[IpcController] 设置开机自启失败:', e)
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 自动更新：检查更新（只检查不下载，由用户确认后再下载）
  ctx.handle('check-for-updates', async () => await ctx.updateController.checkForUpdates(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, hasUpdate: false, error: 'Unauthorized' }
  })

  // 自动更新：启动时后台检查（只提醒，不下载）
  ctx.handle('check-updates-on-startup', async () => await ctx.updateController.checkForUpdatesOnStartup(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, hasUpdate: false, error: 'Unauthorized' }
  })

  // 自动更新：下载最新版本安装包（用户在更新弹窗中确认后调用）
  ctx.handle('download-update', async () => await ctx.updateController.downloadUpdate(), {
    getMainWindow: ctx.getMainWindow
  })

  // 自动更新：重启更新（启动安装程序并退出应用）
  // 安装流程用 app.exit() 跳过 before-quit 的优雅关闭（为避免 NSIS 安装程序与旧进程死锁），
  // 因此必须手动完成：保存会话 → 请求 aria2 关闭并等待进程退出/端口释放 → 启动安装程序。
  // 若安装程序启动失败，则重启下载引擎，避免用户停留在"无引擎"状态。
  ctx.handle('restart-and-install', async () => {
    return await performRestartAndInstall({
      saveSession: (timeoutMs) => ctx.aria2Controller.saveSession(timeoutMs),
      requestShutdownAndWait: (maxWaitMs) => ctx.aria2Controller.requestShutdownAndWait(maxWaitMs),
      restartAndInstall: () => ctx.updateController.restartAndInstall(),
      restartEngine: () => ctx.aria2Controller.restartEngine(),
      logger
    })
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('set-tray-enabled', (event, enabled: boolean) => {
    if (enabled) {
      ctx.trayController.createTray()
    } else {
      ctx.trayController.destroy()
    }
    // 如实回报：托盘可能创建失败（图标缺失、系统限制），
    // 一律返回 success 会让用户以为托盘已启用，最小化后却找不到图标。
    const active = ctx.trayController.getTray() !== null
    return { success: active === !!enabled, enabled: active }
  }, { getMainWindow: ctx.getMainWindow })

  // 入参来自渲染层：类型不对时直接返回失败，而不是把 NaN/undefined 带进 Electron API
  // （setTaskbarProgress 里 Math.min(1, NaN) 仍是 NaN，只能靠内部空 catch 吞掉）
  ctx.handle('set-window-theme', (event, isDark: boolean) => {
    if (typeof isDark !== 'boolean') return { success: false, error: 'invalid_argument' }
    ctx.windowController.setWindowTheme(isDark)
    return { success: true }
  }, { getMainWindow: ctx.getMainWindow })

  // fire-and-forget 通道：渲染层不消费返回值，故失败时显式返回 undefined（而非默认的 Unauthorized 对象）
  ctx.handle('set-taskbar-progress', (event, progress: number, mode?: string) => {
    if (typeof progress !== 'number' || !Number.isFinite(progress)) return
    // 只接受白名单模式，避免把任意字符串透传给 setProgressBar
    const normalizedMode = mode === 'error' || mode === 'paused' ? mode : 'normal'
    ctx.windowController.setTaskbarProgress(progress, normalizedMode)
  }, { getMainWindow: ctx.getMainWindow, failureValue: undefined })

  ctx.handle('system-shutdown', async () => {
    try {
      if (process.platform === 'win32') {
        await runSystemCommand('shutdown', ['/s', '/t', '60']) // 60 秒后关机
      } else if (process.platform === 'darwin') {
        await runSystemCommand('osascript', ['-e', 'tell app "System Events" to shut down'])
      } else {
        await runSystemCommand('shutdown', ['-h', '+1'])
      }
      return { success: true }
    } catch (e) {
      logger.warn('[IpcController] 关机命令执行失败:', e)
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('system-hibernate', async () => {
    try {
      if (process.platform === 'win32') {
        await runSystemCommand('shutdown', ['/h'])
      } else if (process.platform === 'darwin') {
        await runSystemCommand('osascript', ['-e', 'tell app "System Events" to sleep'])
      } else {
        // Linux 的“休眠”对应 hibernate（写盘后断电），不是 suspend（仅睡眠）
        await runSystemCommand('systemctl', ['hibernate'])
      }
      return { success: true }
    } catch (e) {
      logger.warn('[IpcController] 休眠命令执行失败:', e)
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('get-secret-storage-status', () => ({
    available: isSecretEncryptionAvailable(),
    platform: process.platform
  }), { getMainWindow: ctx.getMainWindow })

  ctx.handle('read-clipboard', () => {
    try {
      return clipboard.readText() || ''
    } catch {
      return ''
    }
  }, { getMainWindow: ctx.getMainWindow, failureValue: '' })

  // 写剪贴板：sandbox:true 下渲染层 preload 拿不到 clipboard 模块，统一经主进程。
  // 用途：设置页「复制密钥」——用户要把 RPC 密钥填进浏览器扩展，手工选中很费劲。
  ctx.handle('write-clipboard', (_event, text: string) => {
    try {
      // 只接受字符串并限制长度：剪贴板是共享资源，避免被塞入异常内容
      clipboard.writeText(String(text ?? '').slice(0, 64 * 1024))
      return true
    } catch {
      return false
    }
  }, { getMainWindow: ctx.getMainWindow, failureValue: false })

  ctx.handle('detect-system-proxy', async () => {
    try {
      for (const target of PROXY_PROBE_URLS) {
        let proxy = ''
        try {
          proxy = await session.defaultSession.resolveProxy(target)
        } catch {
          continue // 单个目标探测失败，尝试下一个
        }
        if (proxy && proxy !== 'DIRECT') {
          // proxy 格式如 "PROXY host:port" 或 "SOCKS5 host:port"
          const match = proxy.match(/^(?:PROXY|SOCKS5?|HTTPS)\s+(.+)$/i)
          const proxyUrl = match ? match[1] : proxy
          const protocol = proxy.startsWith('SOCKS') ? 'socks5' : 'http'
          return { success: true, proxy: `${protocol}://${proxyUrl}` }
        }
      }
      return { success: true, proxy: '' }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 系统通知（通过 Electron Notification API，比 Web API 更可靠）
  // 点击通知统一走 WindowController.show()：其内部会先 restore 最小化窗口再显示/聚焦。
  ctx.handle('send-notification', (event, title: string, body: string) => {
    try {
      // 入参来自渲染层：非字符串/空标题直接丢弃，超长文案截断——
      // 系统通知的显示内容不可控，长度没有上限时会把通知中心撑爆
      if (typeof title !== 'string' || !title.trim()) return
      const safeBody = typeof body === 'string' ? body.slice(0, 1000) : ''
      const safeTitle = title.trim().slice(0, 120)
      if (Notification.isSupported()) {
        const notification = new Notification({ title: safeTitle, body: safeBody, silent: false })
        notification.show()
        notification.on('click', () => {
          ctx.windowController.show()
        })
      }
    } catch (e) {
      logger.warn('[IpcController] Failed to send notification:', e)
    }
  }, { getMainWindow: ctx.getMainWindow, failureValue: undefined })

  ctx.handle('system-cancel-shutdown', async () => {
    try {
      if (process.platform === 'win32') {
        await runSystemCommand('shutdown', ['/a'])
      } else if (process.platform === 'linux') {
        // util-linux/systemd 的 shutdown -c 取消已排定的关机
        await runSystemCommand('shutdown', ['-c'])
      } else {
        return { success: false, error: 'Cancel shutdown is not supported on macOS' }
      }
      return { success: true }
    } catch (e) {
      logger.warn('[IpcController] 取消关机失败（可能本就没有待执行的关机）:', e)
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('get-store-value', (event, key: string) => {
    if (!ALLOWED_STORE_KEYS.has(key)) {
      logger.warn(`[IpcController] Blocked access to store key: ${key}`)
      return undefined
    }
    // settings 含 RPC secret：返回前解密。此处走**直读**——渲染层可能刚写入 settings 就回读，
    // 不能拿可能过期的缓存值
    if (key === 'settings') {
      return getSettingsFresh()
    }
    return ctx.store.get(key)
  }, { getMainWindow: ctx.getMainWindow, failureValue: undefined })

  ctx.handle('set-store-value', (event, key: string, value: unknown) => {
    if (!ALLOWED_STORE_KEYS.has(key)) {
      logger.warn(`[IpcController] Blocked write to store key: ${key}`)
      return { success: false, error: 'Key not allowed' }
    }
    try {
      // settings 含 RPC secret：写入前加密，磁盘上不保存明文；
      // 写入口统一走 settingsAccessor，由它保证"写入即刷新缓存"。
      // 同时做结构白名单校验：渲染层被攻破时不能把任意对象持久化进启动配置。
      if (key === 'settings') {
        const sanitized = sanitizeSettingsInput(value)
        saveSettings(sanitized)
        // UPnP 开关变化立即生效：开启则映射、关闭则撤掉映射（不需要重启应用）
        void upnpService.reconcile()
      } else if (key === 'windowState') {
        const sanitized = sanitizeWindowStateInput(value)
        if (!sanitized) return { success: false, error: 'Invalid windowState' }
        ctx.store.set(key, sanitized)
      } else if (key === 'taskSources') {
        const sanitized = sanitizeTaskSourcesInput(value)
        if (!sanitized) return { success: false, error: 'Invalid taskSources' }
        ctx.store.set(key, sanitized)
      }
      return { success: true }
    } catch (error) {
      logger.warn(`[IpcController] Rejected invalid store write for ${key}:`, error)
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 注：守卫后的 `!window` 分支同样返回 {canceled:true}——与校验失败值同形但语义不同，
  // 这个业务分支必须保留
  ctx.handle('show-save-dialog', async (event, options: Electron.SaveDialogOptions) => {
    const window = ctx.windowController.getMainWindow()
    if (window) {
      return await dialog.showSaveDialog(window, options)
    }
    return { canceled: true }
  }, { getMainWindow: ctx.getMainWindow, failureValue: { canceled: true } })

  // 导出 BT 任务的 .torrent：磁力任务靠 aria2 的 bt-save-metadata 在下载目录生成
  // <infoHash>.torrent，这里按 infoHash 精确取回并另存，避免把任意文件暴露给渲染层。
  ctx.handle('export-task-torrent', async (_event, gid: string) => {
    if (typeof gid !== 'string' || !/^[0-9a-fA-F]{16}$/.test(gid)) {
      return { success: false, error: 'invalid_gid' }
    }
    try {
      const settings = getSettingsFresh()
      const status = await callAria2Rpc({
        ...activeRpcOptions(settings),
        method: 'aria2.tellStatus',
        params: [gid, ['gid', 'infoHash', 'dir', 'bittorrent']],
        timeoutMs: 5000
      }) as { infoHash?: string; dir?: string; bittorrent?: { info?: { name?: string } } }
      if (!status?.infoHash) {
        return { success: false, error: 'not_bittorrent' }
      }
      const sourcePath = path.join(String(status.dir || ''), `${status.infoHash}.torrent`)
      if (!fs.existsSync(sourcePath)) {
        return { success: false, error: 'metadata_not_saved' }
      }
      const window = ctx.windowController.getMainWindow()
      const defaultName = status.bittorrent?.info?.name
        ? `${status.bittorrent.info.name}.torrent`
        : `${status.infoHash}.torrent`
      const result = window
        ? await dialog.showSaveDialog(window, {
          title: 'Save .torrent',
          defaultPath: defaultName,
          filters: [{ name: 'BitTorrent', extensions: ['torrent'] }]
        })
        : { canceled: true, filePath: undefined }
      if (result.canceled || !result.filePath) return { success: false, canceled: true }
      await fs.promises.copyFile(sourcePath, result.filePath)
      return { success: true, path: result.filePath }
    } catch (error) {
      logger.warn('[IpcController] Export torrent failed:', error)
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('show-open-dialog', async (event, options: Electron.OpenDialogOptions) => {
    const window = ctx.windowController.getMainWindow()
    if (window) {
      return await dialog.showOpenDialog(window, options)
    }
    return { canceled: true }
  }, { getMainWindow: ctx.getMainWindow, failureValue: { canceled: true } })

  // 渲染层异常日志落 electron-log：打包后用户打不开 devtools，没有这条通道，
  // 渲染进程的报错就完全不可见（用户只能描述"白屏了/不动了"）。
  // 只记录文案与堆栈，来源可信面为主窗口本身（工厂已校验）；限长防异常大对象刷爆日志。
  ctx.listen('renderer-error', (_event, payload: { message: string; stack?: string; kind?: string }) => {
    const kind = payload?.kind ?? 'error'
    const text = String(payload?.message ?? '').slice(0, 2000)
    const stack = String(payload?.stack ?? '').slice(0, 6000)
    logger.error(`[Renderer:${kind}] ${text}${stack ? `\n${stack}` : ''}`)
  }, { getMainWindow: ctx.getMainWindow })
}
