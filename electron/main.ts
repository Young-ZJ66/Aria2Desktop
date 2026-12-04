import { app, dialog } from 'electron'
import Store from 'electron-store'
import * as path from 'path'
import * as fs from 'fs'
import { WindowController } from './controllers/WindowController'
import { TrayController } from './controllers/TrayController'
import { Aria2Controller } from './controllers/Aria2Controller'
import { IpcController } from './controllers/IpcController'
import { AppLifecycle } from './controllers/AppLifecycle'
import { TrackerSubscriptionService } from './services/trackerSubscriptionService'
import { RssSubscriptionService } from './services/rssSubscriptionService'
import { WatchFolderService } from './services/watchFolderService'
import { initWebhookDispatchService } from './services/webhookDispatchService'
import { SpeedScheduler } from './services/speedScheduler'
import { DownloadScheduler } from './services/downloadScheduler'
import { upnpService } from './services/upnpService'
import { ExtensionApiServer } from './services/extensionApiServer'
import { webConsoleServer } from './services/webConsoleServer'
import { appState } from './utils/appState'
import { bindSettingsStore, getSettings } from './utils/settingsAccessor'
import { setRuntimeLocaleProvider } from './utils/mainLocaleRuntime'
import { setupLogging, createLogger } from './utils/logger'
import { isPackagedApp } from './utils/appEnv'
import type { StoreData } from './types/store'

// E2E / CI：允许把 userData 指向隔离目录，避免自动化测试读写开发者真实的设置、插件与任务记录。
// 只在显式设置环境变量时生效（正常运行不受影响），且必须早于任何 app.getPath / 日志初始化。
const e2eUserData = process.env.ARIA2_E2E_USER_DATA
if (e2eUserData) {
  app.setPath('userData', e2eUserData)
}

// 日志初始化尽早执行：后续所有模块的日志都走统一出口（级别/落盘策略见 utils/logger.ts）
setupLogging()
const logger = createLogger('Main')

/**
 * 全局兜底：逃逸的 Promise 拒绝与未捕获异常只记日志，不让主进程直接退出。
 *
 * 为什么必须有：Node 默认 `--unhandled-rejections=throw`，Electron 不覆盖该默认，
 * 而本应用是**常驻下载器**——单个后台 Promise 漏 catch（本地接口收到畸形请求、
 * 插件钩子返回 rejected promise 等）就会让整个应用连同进行中的下载一起消失。
 * 这类失败的影响面应被限制在"这一次操作"，而不是整个进程。
 *
 * 取舍：uncaughtException 后进程状态可能已不可信，理论上"崩溃重启"更干净；
 * 但对下载器而言，用户更在意下载不中断，且启动期的严重失败已有显式分支处理
 * （见下方 whenReady 的 try/catch → app.quit()），故此处选择记录并继续。
 */
process.on('unhandledRejection', (reason) => {
  logger.error('未捕获的 Promise 拒绝（已记录并忽略，避免主进程退出）:', reason)
})
process.on('uncaughtException', (error) => {
  logger.error('未捕获的异常（已记录并忽略，避免主进程退出）:', error)
})

// Windows：显式声明 AppUserModelID，让系统通知与任务栏分组归属到本应用。
// 生产环境取值必须与 electron-builder 写入快捷方式的 AUMID 一致——已核实 NSIS 模板
// (app-builder-lib/templates/nsis/include/installer.nsh) 用 WinShell::SetLnkAUMI "${APP_ID}"
// 把开始菜单/桌面快捷方式设为 build.appId，故此处取 'com.aria2desktop.app'。
// 硬编码属有意为之：运行期拿不到 build 配置，而值不一致只会静默失效；
// 因此改动 package.json 的 build.appId 时必须同步这里。
// 开发环境没有已注册的快捷方式，按 Electron 官方文档用 execPath。
// 注意：这不会让开发模式的任务栏图标变成自定义图标（任务栏取的是 exe 内嵌图标 /
// AUMID 关联快捷方式的图标），它解决的是通知归属与任务栏分组。
if (process.platform === 'win32') {
  app.setAppUserModelId(isPackagedApp ? 'com.aria2desktop.app' : process.execPath)
}

// Linux AppImage：Chromium 的 setuid 沙箱依赖 `chrome-sandbox` 具备 root:4755 权限，
// 而 AppImage 以只读镜像挂载，安装时无法设置该权限位。electron-builder 生成的 AppRun
// 已内置探测：当 `unshare -Ur true` 失败（用户命名空间不可用）时会自动追加
// `--no-sandbox`；deb/rpm 安装包则由 electron-builder 正确设置权限位，保持沙箱开启。
//
// 这里刻意不再调用 `app.commandLine.appendSwitch('no-sandbox')`：主进程代码执行时
// Chromium 沙箱已经完成初始化，此时追加开关不会真正关闭沙箱，反而会在 AppImageHub /
// Firejail 等环境中触发 Chromium 共享内存分配失败（platform_shared_memory_region_posix
// 报 "No such process"），最终渲染进程 ERR_FAILED、主窗口空白只剩托盘图标。
// 需要关闭沙箱的场景必须由 AppRun 在 exec 前通过 argv 传入，而不是在 main.ts 里追加。


// ==========================================
// 配置和路径设置
// ==========================================

/** 应用可执行文件所在目录（仅用于定位旧版数据） */
const getAppDirectory = () => {
  if (isPackagedApp) {
    return path.dirname(process.execPath)
  } else {
    return process.cwd()
  }
}

/**
 * 数据根目录：统一使用 userData（Electron 惯例）。
 * 避免把设置 / aria2 配置 / 会话写入安装目录——
 * 提权安装到 Program Files 或便携版解压到只读位置时会写入失败。
 */
const getDataRoot = () => app.getPath('userData')

/**
 * 一次性迁移旧版数据（exe 旁的 data/ 目录）到 userData。
 * 仅当旧数据存在且新位置尚无对应文件时复制，不删除旧文件。
 * 完成一次后写入标记文件，避免每次启动重复扫描/复制。
 */
function migrateLegacyData(): void {
  const legacyDataDir = path.join(getAppDirectory(), 'data')
  if (!fs.existsSync(legacyDataDir)) return

  const flagFile = path.join(getDataRoot(), '.legacy-data-migrated')
  if (fs.existsSync(flagFile)) return

  const migrations: Array<{ from: string; to: string }> = [
    // electron-store 设置文件
    {
      from: path.join(legacyDataDir, 'config', 'aria2-desktop-settings.json'),
      to: path.join(getDataRoot(), 'config', 'aria2-desktop-settings.json')
    },
    // aria2 配置与会话文件
    {
      from: path.join(legacyDataDir, 'aria2', 'aria2.conf'),
      to: path.join(getDataRoot(), 'aria2', 'aria2.conf')
    },
    {
      from: path.join(legacyDataDir, 'aria2', 'aria2.session'),
      to: path.join(getDataRoot(), 'aria2', 'aria2.session')
    }
  ]

  let failed = 0
  for (const { from, to } of migrations) {
    try {
      if (!fs.existsSync(from) || fs.existsSync(to)) continue
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
      logger.info(`已迁移旧版数据: ${from} -> ${to}`)
    } catch (error) {
      failed++
      logger.warn(`迁移旧版数据失败 ${from}:`, error)
    }
  }

  // 只有全部成功才写标记；单项失败留待下次启动重试，避免旧数据永久缺失
  if (failed > 0) {
    logger.warn(`旧版数据迁移存在 ${failed} 项失败，将在下次启动重试`)
    return
  }
  try {
    fs.writeFileSync(flagFile, Date.now().toString(), 'utf-8')
  } catch (error) {
    logger.warn('写入迁移标记失败:', error)
  }
}

const getConfigDirectory = () => {
  const configDir = path.join(getDataRoot(), 'config')
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true })
  }
  return configDir
}

migrateLegacyData()
const configDir = getConfigDirectory()
const store = new Store<StoreData>({
  cwd: configDir,
  name: 'aria2-desktop-settings',
  // 与 aria2.conf 保持一致：设置 JSON 可能包含 rpc-secret，限制为仅当前用户可读写
  configFileMode: 0o600
})
// 安全说明：settings.aria2.secret 与 connectionProfiles[].config.secret 已通过 safeStorage
// 加密存储（见 utils/secretCipher.ts），磁盘上不保存明文，并对旧明文数据透明兼容。

// 绑定 settings 访问器：此后主进程统一经 utils/settingsAccessor 读/写 settings
//（缓存与失效语义见该模块注释）。必须早于控制器实例化——未绑定即调用会直接抛错。
bindSettingsStore(store)
// 主进程通知/托盘/对话框的语言跟随应用设置，而不是仅跟随系统语言（见 mainLocaleRuntime）。
setRuntimeLocaleProvider(() => getSettings().language)

// ==========================================
// 控制器初始化
// ==========================================

const windowController = new WindowController(store)
const trayController = new TrayController(windowController)
// 关窗拦截要知道「托盘此刻是否真的存在」：设置里开着最小化到托盘、但托盘创建失败时，
// 若仍把窗口藏起来，用户既看不到托盘图标也没有任务栏入口，进程活着却无法唤回界面
windowController.setTrayActiveProvider(() => trayController.getTray() !== null)
const aria2Controller = new Aria2Controller(windowController)
const ipcController = new IpcController(windowController, trayController, aria2Controller, store)
const trackerSubscriptionService = new TrackerSubscriptionService(store, aria2Controller, windowController)
const rssSubscriptionService = new RssSubscriptionService(store, windowController)
const watchFolderService = new WatchFolderService(store, windowController)
// Webhook 投递队列：完成规则把 webhook 动作交给它，失败按指数退避重试。
// initWebhookDispatchService 同时把实例登记为模块级单例，供 completionRuleService 取用。
const webhookDispatchService = initWebhookDispatchService(
  store,
  globalThis.fetch,
  () => windowController.getMainWindow()
)
const speedScheduler = new SpeedScheduler()
const downloadScheduler = new DownloadScheduler()
// 引擎每次（重新）启动后，aria2 的全局选项都回到配置文件里的值：
// 让调度器把当前规则的限速重新下发一次，否则崩溃自动重启后限速会静默消失
aria2Controller.setEngineStartedListener(() => {
  speedScheduler.reapply()
  downloadScheduler.reapply()
  // 引擎恢复：清掉托盘的异常态（否则引擎已手动重启成功，托盘还挂着"已停止自动重启"）
  trayController.clearEngineGaveUp()
  // 引擎每次真的起来了都告诉界面一声：既用于收掉"已放弃自动重启"那条红色提示，
  // 也让界面对"手动重启成功了"有回应
  const win = windowController.getMainWindow()
  if (win && !win.isDestroyed()) win.webContents.send('aria2-engine-started')
})
// 崩溃自动重启是个"静默事件"：界面只会看到连接状态闪一下，
// 用户不知道为什么下载卡了几秒。把这件事推给渲染层，让它给一句说明。
aria2Controller.setEngineCrashListener((retryCount) => {
  const win = windowController.getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('aria2-engine-crashed', { retryCount })
  }
})
// 连续重启失败达到上限后不再自动重启，界面必须知道"它已经不会再起来了"，
// 否则用户会一直等一个永远不会恢复的连接。
//
// 三条通道缺一不可：渲染层 toast（窗口可见时最显眼）、系统通知（窗口隐藏/最小化到托盘/
// 无头模式时唯一能触达用户的方式）、托盘异常态（之后随时能看到"它已经停了"）。
aria2Controller.setEngineGaveUpListener((attempts) => {
  const win = windowController.getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send('aria2-engine-gave-up', { attempts })
  }
  trayController.setEngineGaveUp(attempts)
  appLifecycle.notifyEngineGaveUp(attempts)
})

/**
 * 浏览器扩展本地接口：扩展把链接交给 App 解析（分类/重名/选项统一由 App 决策）。
 * 依赖以回调注入，服务本身不反向依赖控制器；鉴权/来源判定见 utils/extensionApiCore。
 */
const extensionApiServer = new ExtensionApiServer({
  getAppVersion: () => app.getVersion(),
  getEngineProcessInfo: () => aria2Controller.getProcessInfo(),
  // 配对确认：无 GUI / 内置对话框不可用时的兜底（回车/Esc 一律视为拒绝——放行必须是有意识的点击）。
  // 正常路径由服务内的 showPairingGrantDialog(info) 展示净化后的扩展名称/ID/来源与实际 scope；
  // 这里保持固定提示语，不携带请求侧数据。
  confirmPairing: async () => {
    const choice = await dialog.showMessageBox({
      type: 'question',
      title: 'Aria2 Desktop',
      buttons: ['允许配对 / Allow', '拒绝 / Deny'],
      defaultId: 1,
      cancelId: 1,
      message: '浏览器扩展请求与 Aria2 Desktop 配对\nA browser extension requests pairing',
      detail:
        '允许后，该扩展将获得受限访问令牌（不含删除权限），可直接发送下载。\n' +
        'Allowing grants the extension a restricted access token (no delete permission).\n\n' +
        '仅在你刚刚安装扩展时允许；不明来历请拒绝。\n' +
        'Only allow this while installing your own extension — deny unknown requests.'
    })
    return choice.response === 0
  },
  // 扩展发起的流媒体下载没有经过渲染层，需要把事件转发给主窗口才能进入下载列表
  sendStreamEvent: (event) => {
    const win = windowController.getMainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('stream-download-event', event)
  }
})

// 设置页要显示"扩展是旧版吗"：把最近一次扩展连接注入 IPC。
// 服务在本控制器之后才构造，所以用注入而不是构造参数（见 attachExtensionStatusProvider）
ipcController.attachExtensionStatusProvider(() => extensionApiServer.getExtensionConnection())

// 设置页「浏览器扩展」卡片：列出已配对扩展并撤销（此前配对令牌只能由扩展自己解除）
ipcController.attachExtensionApiServerProvider(() => extensionApiServer)

// 创建 AppLifecycle 协调器
const appLifecycle = new AppLifecycle(
  store,
  windowController,
  trayController,
  aria2Controller,
  ipcController
)

// ==========================================
// 应用生命周期
// ==========================================

const gotTheLock = app.requestSingleInstanceLock()

/** 从命令行参数或协议 URL 中提取待处理的下载链接 */
function extractPendingUrl(argv: string[]): string | null {
  // Windows: 协议链接作为命令行参数传入（如 magnet:?xt=urn:btih:...）
  for (const arg of argv) {
    if (arg.startsWith('magnet:')) return arg
  }
  return null
}

/** 从命令行参数中提取 .torrent / .metalink 文件路径（系统文件关联打开） */
function extractPendingTaskFilePath(argv: string[]): string | null {
  for (const arg of argv) {
    if (!arg || arg.startsWith('-')) continue
    const ext = path.extname(arg).toLowerCase()
    if (ext === '.torrent' || ext === '.metalink' || ext === '.meta4') return arg
  }
  return null
}

/** 文件关联投递的最大文件尺寸，防止把异常大文件读入内存 */
const MAX_TASK_FILE_BYTES = 20 * 1024 * 1024

interface PendingTaskFilePayload {
  name: string
  data: string
  kind: 'torrent' | 'metalink'
}

/**
 * 待投递的协议链接队列。
 *
 * 为什么需要队列：主进程拿到链接的时机可能早于渲染层注册监听（冷启动尤其常见，
 * 而渲染层的监听要等 `onMounted` 里一次 IPC 往返之后才注册）。
 * 之前用固定 1000ms/500ms 定时器赌"那时渲染层已经就绪"——赌输就**静默丢链接**，
 * 用户点了磁力链接却什么都没发生。现在改为"渲染层就绪（app-ready）后统一投递"。
 */
const pendingDownloadUrls: string[] = []
const pendingTaskFiles: PendingTaskFilePayload[] = []
let rendererReady = false

/** 投递一个待处理链接；渲染层未就绪时先入队 */
function sendPendingUrl(url: string): void {
  const win = windowController.getMainWindow()
  if (!rendererReady || !win || win.isDestroyed() || !windowController.isRendererContentReady()) {
    pendingDownloadUrls.push(url)
    return
  }
  win.webContents.send('pending-download-url', url)
}

/** 投递一个待处理的种子/元链接文件；渲染层未就绪时先入队 */
function sendPendingTaskFile(payload: PendingTaskFilePayload): void {
  const win = windowController.getMainWindow()
  if (!rendererReady || !win || win.isDestroyed() || !windowController.isRendererContentReady()) {
    pendingTaskFiles.push(payload)
    return
  }
  win.webContents.send('pending-task-file', payload)
}

/** 读取并投递一个由系统文件关联打开的 .torrent/.metalink 文件 */
async function queueTaskFileFromPath(filePath: string): Promise<void> {
  try {
    const ext = path.extname(filePath).toLowerCase()
    const kind: 'torrent' | 'metalink' = ext === '.torrent' ? 'torrent' : 'metalink'
    const stat = await fs.promises.stat(filePath)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TASK_FILE_BYTES) {
      logger.warn('忽略无法处理的关联文件:', filePath)
      return
    }
    const data = await fs.promises.readFile(filePath)
    sendPendingTaskFile({ name: path.basename(filePath), data: data.toString('base64'), kind })
  } catch (error) {
    logger.warn('读取关联文件失败:', filePath, error)
  }
}

/** 渲染层就绪：把启动期缓存的链接与文件按到达顺序补投 */
function flushPendingUrls(): void {
  rendererReady = true
  // 导入设置可能发生在渲染层就绪之前（此时 send 会丢），就绪后补投一次"需重启引擎"提示
  if (aria2Controller.consumeEngineRestartNotice()) {
    const win = windowController.getMainWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('config:changed', { key: 'engine-restart-required', value: true })
    }
  }
  const queued = pendingDownloadUrls.splice(0, pendingDownloadUrls.length)
  for (const url of queued) {
    sendPendingUrl(url)
  }
  const queuedFiles = pendingTaskFiles.splice(0, pendingTaskFiles.length)
  for (const file of queuedFiles) {
    sendPendingTaskFile(file)
  }
}

windowController.setOnRendererReady(flushPendingUrls)

/**
 * 把主窗口带到前台；窗口已不存在（被销毁）时先重建。
 *
 * show() 只对现存的窗口有效。进程还在、窗口已经没了的时候（例如托盘不可用期间窗口被关掉，
 * 或托盘异常消失后关窗），单纯 show() 什么也不会发生——用户再次启动应用，看到的却是"没有任何反应"，
 * 进程作为无界面的残留继续占着 RPC 端口。--headless 与退出流程中不建窗（与 activate 的处理一致）。
 */
function showOrCreateMainWindow(): void {
  const mainWindow = windowController.getMainWindow()
  if (mainWindow && !mainWindow.isDestroyed()) {
    windowController.show()
    return
  }
  if (process.argv.includes('--headless') || appState.hasShutdownStarted()) return
  windowController.createWindow()
}

if (!gotTheLock) {
  app.quit()
} else {
  // 注册 magnet: 协议处理器（生产环境才注册，避免干扰开发环境）。
  // 各平台的落地方式不同，但都由打包配置提供底层声明：
  // - Windows：写注册表，无需额外声明；
  // - macOS：需要 Info.plist 的 CFBundleURLTypes（package.json build.protocols 生成），
  //   LSSetDefaultHandlerForURLScheme 才会生效；
  // - Linux：需要 .desktop 声明 x-scheme-handler/magnet（build.linux.mimeTypes）。
  if (isPackagedApp) {
    app.setAsDefaultProtocolClient('magnet')
  }

  // macOS: 系统文件关联通过 open-file 事件传入文件路径
  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    showOrCreateMainWindow()
    void queueTaskFileFromPath(filePath)
  })

  // macOS/Linux: 通过 open-url 事件接收协议链接
  app.on('open-url', (event, url) => {
    event.preventDefault()
    if (url && url.startsWith('magnet:')) {
      showOrCreateMainWindow()
      // 渲染层未就绪时由 sendPendingUrl 入队，app-ready 后补投
      sendPendingUrl(url)
    }
  })

  app.on('second-instance', (_event, argv) => {
    showOrCreateMainWindow()
    // Windows: 从 second-instance 的 argv 中提取协议链接
    const pendingUrl = extractPendingUrl(argv)
    if (pendingUrl) {
      sendPendingUrl(pendingUrl)
    }
    const taskFilePath = extractPendingTaskFilePath(argv)
    if (taskFilePath) {
      void queueTaskFileFromPath(taskFilePath)
    }
  })

  app.whenReady().then(async () => {
    logger.info('应用就绪，开始初始化...')

    try {
      // 注册 Tracker 订阅相关的 IPC（独立于 settings 页面的连接状态，随时可用）
      trackerSubscriptionService.registerIpcHandlers()
      // 注册 RSS 订阅/监听文件夹自动导入的 IPC（设置页"自动导入"两块面板使用）
      rssSubscriptionService.registerIpcHandlers()
      watchFolderService.registerIpcHandlers()
      // 注册 Webhook 投递队列的 IPC（设置页"Webhook 投递队列"面板使用）
      webhookDispatchService.registerIpcHandlers()
      // 清扫上次异常退出遗留的流媒体临时目录与 yt-dlp 标记文件（首条流媒体下载前还会再扫一次）。
      // 动态引入：该模块不参与启动流程，清扫失败只记日志，不影响初始化。
      void import('./services/streamDownloadService')
        .then((module) => module.sweepStaleStreamTempFiles())
        .catch((error) => logger.warn('[Main] 清扫流媒体临时文件失败:', error))
      // 通过 AppLifecycle 初始化所有子系统
      await appLifecycle.initialize()
      // App 就绪后启动 Tracker 每日订阅（含开机补拉 + 定时更新）
      trackerSubscriptionService.initialize()
      // 启动 RSS 订阅拉取（60 秒 ticker，订阅各自到期才真正拉取）与
      // 监听文件夹扫描（15 秒 ticker；首跳只学习文件大小，稳定后才导入）
      rssSubscriptionService.initialize()
      watchFolderService.initialize()
      // 启动 Webhook 队列投递（15 秒 ticker；到期条目才真正发请求，入队时另有立即投递）
      webhookDispatchService.initialize()
      // 启动速度调度器（每分钟检查是否需要切换限速）
      speedScheduler.start()
      // 启动定时下载调度器（每分钟检查是否需要暂停/恢复全部任务）
      downloadScheduler.start()
      // 启动 UPnP 端口映射（设置开启时映射 BT/DHT 端口；失败静默降级）
      // 设置页里切换开关也会调同一个 reconcile()，不用重启应用
      void upnpService.reconcile()
      // 启动浏览器扩展本地接口（失败不影响其它功能，扩展侧会自动回落）
      extensionApiServer.start()
      // 启动 Headless Web 控制台（设置开启时监听；端口/令牌在设置页查看）
      void webConsoleServer.apply()
      // 设置页修改 Web 控制台开关/端口/白名单后即时生效，无需重启应用
      store.onDidChange('settings.webConsole', () => { void webConsoleServer.apply() })

      // 处理启动时的协议链接（Windows 首次启动通过 argv 传入）：
      // 此时渲染层通常尚未就绪，sendPendingUrl 会入队并在 app-ready 后补投
      const startupUrl = extractPendingUrl(process.argv)
      if (startupUrl) {
        sendPendingUrl(startupUrl)
      }
      const startupTaskFile = extractPendingTaskFilePath(process.argv)
      if (startupTaskFile) {
        void queueTaskFileFromPath(startupTaskFile)
      }

      logger.info('应用初始化完成')
    } catch (error) {
      logger.error('应用初始化失败:', error)
      // 如果初始化严重失败，退出应用
      app.quit()
    }
  })

  app.on('window-all-closed', () => {
    const settings = getSettings()
    const minimizeToTray = settings.minimizeToTray !== false
    const platform = process.platform

    // 设置里开着"最小化到托盘"不等于托盘真的存在：托盘创建失败时关窗拦截会放行销毁，这里若仍按设置
    // 留在后台，进程就再没有任何界面入口（没有托盘图标、没有任务栏窗口），只能从任务管理器结束。
    // 所以驻留后台的前提是托盘确实可用；macOS 习惯上关窗不退出，保持不变。
    const trayAlive = trayController.getTray() !== null
    logger.info('所有窗口已关闭', { minimizeToTray, trayAlive, platform })

    if (platform === 'darwin' || (minimizeToTray && trayAlive)) {
      return
    }
    app.quit()
  })

  app.on('activate', () => {
    // --headless 下不建窗：否则 macOS 上任何一次"点 Dock 图标"都会把无头进程变成有界面进程
    if (process.argv.includes('--headless')) return
    const mainWindow = windowController.getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed()) {
      windowController.createWindow()
    } else {
      windowController.show()
    }
  })

  app.on('before-quit', async (e) => {
    // 优雅关闭只执行一次：首次 quit 达到时 preventDefault 并执行 shutdown，
    // shutdown 完成后 finally 中的 app.quit() 再次触发本事件，此时直接放行。
    // 托盘"退出"也走同一路径（TrayController 仅 markQuitting 放行窗口 close 拦截，不做关闭）。
    if (appState.hasShutdownStarted()) return

    e.preventDefault()
    appState.markQuitting()
    appState.markShutdownStarted()

    logger.info('应用退出中，开始优雅关闭...')

    try {
      // 渲染层的合批落盘（完成任务记录/时间记录）走 300ms 防抖 + 异步 IPC，
      // Vue 的 onUnmounted 在窗口销毁时不会触发——必须在退出链路这里显式通知渲染层
      // flush 并等待写盘完成，否则合批窗口内的记录随进程一起丢失。
      // 渲染层未就绪/已销毁时跳过（无未落盘数据可言）。
      await windowController.flushRendererData()
      await appLifecycle.shutdown()
      // 关闭 Tracker 订阅定时器，避免退出阻塞
      trackerSubscriptionService.shutdown()
      // 关闭 RSS 订阅/监听文件夹的定时器（都是纯 clearInterval，不阻塞退出）
      rssSubscriptionService.shutdown()
      watchFolderService.shutdown()
      webhookDispatchService.shutdown()
      speedScheduler.stop()
      downloadScheduler.stop()
      upnpService.stop()
      // 关闭浏览器扩展本地接口
      extensionApiServer.stop()
      // 关闭 Headless Web 控制台
      await webConsoleServer.stop()
      logger.info('优雅关闭完成')
    } catch (error) {
      logger.error('优雅关闭出错:', error)
    } finally {
      app.quit()
    }
  })

  // 处理信号：直接触发 quit，由 before-quit 执行优雅关闭
  // SIGINT: Ctrl+C（开发/终端启动）；SIGTERM: 容器/服务管理器停止；SIGHUP: 终端断开（POSIX）
  const handleTerminationSignal = () => {
    app.quit()
  }
  process.on('SIGINT', handleTerminationSignal)
  process.on('SIGTERM', handleTerminationSignal)
  if (process.platform !== 'win32') {
    process.on('SIGHUP', handleTerminationSignal)
  }
}

