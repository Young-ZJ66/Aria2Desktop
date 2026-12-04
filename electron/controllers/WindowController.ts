import { BrowserWindow, Menu, shell, screen, nativeTheme, session, app, clipboard, dialog } from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'url'
import Store from 'electron-store'
import { appState } from '../utils/appState'
import { getSettings } from '../utils/settingsAccessor'
import { registerSecureListener } from '../utils/ipcSecurity'
import { DEV_ALLOWED_ORIGINS, normalizeFileUrl } from '../utils/ipcSecurityCore'
import { isAllowedExternalUrl } from '../utils/externalUrlCore'
import { CSP_POLICY } from '../utils/cspPolicy'
import { resolveAppIconPath, resolveRendererIndexPath } from '../utils/resolvePaths'
import { createLogger } from '../utils/logger'
import { isPlausibleBounds, pickStoredBounds } from '../utils/windowBoundsCore'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import { rendererCrashCopy } from '../utils/mainProcessCopy'
import type { StoreData, WindowState } from '../types/store'

// 本文件日志文案自带 [WindowController] 前缀（历史风格），故 scope 传空避免前缀重复
const logger = createLogger('')

/**
 * `window.open` 里唯一单独放行的协议。
 *
 * 站点类 URL 走 externalUrlCore 的站点白名单（与 IPC 的 open-external-url 同一口径）；
 * mailto 不指向网站，白名单对它没有意义，单独放行。
 */
const MAILTO_PROTOCOL = 'mailto:'

/** 渲染进程连续崩溃超过此次数就停止自动重载，转为让用户决定重启还是关闭 */
const MAX_RENDERER_CRASH_RELOADS = 3
/**
 * 崩溃计数在页面稳定运行多久后归零。
 *
 * 不归零的后果：一个跑了一整天、期间偶发崩过 3 次的应用，第 4 次偶发崩溃会直接弹
 * "请重启应用"的对话框，用户会以为程序坏了。60 秒足够把"崩溃循环"（每次重载后
 * 立刻再崩，计时器永远走不完）与"偶发"区分开。
 */
const CRASH_COUNT_RESET_MS = 60_000

/** 等待内容就绪的最大重试次数与间隔（100 次 × 100ms = 10 秒上限） */
const MAX_SHOW_RETRIES = 100
const SHOW_RETRY_INTERVAL = 100

export class WindowController {
  private mainWindow: BrowserWindow | null = null
  private store: Store<StoreData>
  /**
   * 「首帧已渲染」（ready-to-show）。与 IPC 就绪分开记录：
   * ready-to-show 只说明 HTML 画出来了，渲染层的 IPC 监听（app-ready）可能还没注册，
   * 此时按「渲染层就绪」给它发消息会静默丢失（例：engine-restart-required 补投失效）。
   */
  private isPageLoaded = false
  /** 渲染层已发来 app-ready：preload 与渲染层的 IPC 监听均已注册完毕，可以安全投递消息 */
  private isIpcReady = false
  /**
   * "关窗即退出"路径是否已开始刷盘（见 close 处理器）。
   * 用途：第一次 close 先拦下来刷盘、刷完再真正销毁；期间用户再点关闭不会叠加第二次刷盘。
   */
  private closeFlushStarted = false
  /**
   * 供 ipcSecurity 工厂使用的窗口取值器。
   * 注意与其它控制器传 `windowController.getMainWindow()` 不同，这里直接用本类字段——
   * 但事件触发时 this.mainWindow 已是创建好的窗口，判定口径与其它处一致。
   */
  private windowRef = () => this.mainWindow
  /** 等待内容就绪的重试定时器（去重：窗口重建/重复调用 show() 时避免叠加多次重试链） */
  private pendingShowTimer: NodeJS.Timeout | null = null
  /**
   * 渲染层就绪回调（由 main.ts 注入，用于投递启动期缓存的协议链接）。
   * 用"就绪信号"而不是固定延时：冷启动耗时不确定，赌时间必然偶尔丢链接。
   */
  private onRendererReady: (() => void) | null = null
  /**
   * 托盘是否真实存在（由 main.ts 在 TrayController 创建后注入）。
   * 关窗拦截必须问它，而不是只信设置里的 minimizeToTray：托盘可能创建失败。
   */
  private isTrayActive: () => boolean = () => false
  /** 渲染进程崩溃计数（窗口重建时归零；稳定运行 CRASH_COUNT_RESET_MS 后归零） */
  private rendererCrashCount = 0
  /** 崩溃计数的归零计时器（见 did-finish-load 处理） */
  private crashCountResetTimer: NodeJS.Timeout | null = null

  /** 注入托盘存活探测（main.ts 只注入一次；传 null 表示没有托盘能力） */
  public setTrayActiveProvider(provider: (() => boolean) | null): void {
    this.isTrayActive = provider ?? (() => false)
  }

  /** 注册渲染层就绪回调（覆盖式：main.ts 只注册一次） */
  public setOnRendererReady(callback: (() => void) | null): void {
    this.onRendererReady = callback
  }

  /** 当前窗口的渲染层是否已完成 app-ready（窗口重建后为 false） */
  public isRendererContentReady(): boolean {
    // 只认 app-ready：调用方（main.ts 的协议链接补投、engine-restart-required）
    // 都是在给渲染层投递 IPC 消息，ready-to-show 不足以证明监听已注册
    return this.isIpcReady
  }

  /**
   * 退出前通知渲染层把合批中的数据刷盘，并等待写盘完成。
   *
   * 为什么必须走这条链路：渲染层的任务记录/时间记录走 300ms 防抖 + 异步 IPC，
   * 而 Vue 的 onUnmounted 在窗口销毁时不会触发——渲染层的 flush 钩子在所有退出
   * 路径上都是死代码。真正的刷盘时机只能由主进程在 before-quit 里给出。
   *
   * 渲染层未就绪（启动早期退出）或窗口已销毁时直接返回：此时没有合批数据可言。
   * 渲染层无响应时 2 秒超时兜底——退出链路不能被挂起的 IPC 拖死。
   */
  public async flushRendererData(): Promise<void> {
    const win = this.mainWindow
    if (!this.isIpcReady || !win || win.isDestroyed()) return
    try {
      await Promise.race([
        win.webContents.executeJavaScript(
          'window.__flushPendingTaskData ? window.__flushPendingTaskData() : Promise.resolve()',
          true
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 2000))
      ])
    } catch {
      // 渲染层已崩溃等情况：放弃刷盘，退出流程继续
    }
  }

  constructor(store: Store<StoreData>) {
    this.store = store

    // 注入 CSP 响应头（纵深防御）。注意：webRequest 仅对 http(s) 响应生效，
    // 生产环境 file:// 页面仍依赖 index.html 中的 meta 标签兜底
    this.setupCsp()

    // 监听渲染进程的 app-ready 消息（只注册一次，避免重复创建窗口时叠加监听器）
    // 经工厂注册：来源校验（必须为主窗口）由工厂保证，防止其他 webContents 伪造就绪信号
    registerSecureListener('app-ready', () => {
      logger.debug('[WindowController] Received app-ready from renderer')
      this.isIpcReady = true
      // 渲染层的 IPC 监听此刻已注册完毕，可以安全投递启动期缓存的协议链接
      this.onRendererReady?.()
    }, { getMainWindow: this.windowRef })

    /**
     * 「下载完成后关闭应用」走此通道（preload 用 send，故为事件而非 invoke）。
     *
     * 语义是**退出应用**而非"关掉窗口"：这里不能调 window.close()——本类的 close 拦截
     * 在 minimizeToTray 开启时会把"关闭"改成"隐藏到托盘"，与用户所选「关闭应用」不符。
     * 与托盘「退出」菜单同路径：先 markQuitting() 让 close 拦截放行，
     * 再 app.quit() 走 before-quit 的优雅关闭（保存 aria2 会话后退出）。
     */
    registerSecureListener('window-close', () => {
      appState.markQuitting()
      app.quit()
    }, { getMainWindow: this.windowRef })
  }

  /** 通过响应头注入 CSP，不依赖渲染层 meta（开发环境对 localhost:5173 生效） */
  private setupCsp(): void {
    // session.defaultSession 仅在 app ready 之后可用，构造函数执行时（whenReady 之前）调用
    // 会抛 "Session can only be received when app is ready"，因此延迟到就绪后再注册。
    app.whenReady().then(() => {
      session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            // 与 index.html 的 meta 共用同一份策略（见 utils/cspPolicy.ts 的说明）；
            // 生产加载 file:// 页面时本头不生效，只能靠 meta，因此两处必须完全一致
            'Content-Security-Policy': [CSP_POLICY]
          }
        })
      })

      // 权限一律拒绝：本应用不需要摄像头/麦克风/定位等 Chromium 权限——
      // 系统通知走主进程 Notification API、剪贴板走主进程 IPC，渲染层也没有申请过任何权限。
      // 拒绝而不是放任，避免渲染层被注入后借权限接口扩大影响面。
      session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
        logger.debug('[WindowController] Denied permission request:', permission)
        callback(false)
      })
    })
  }

  /**
   * 主窗口是否允许导航到该 URL。
   *
   * 判定口径与 IPC 来源校验保持一致（同一套常量与归一化函数）：
   * - 开发环境：Vite dev server 的精确 origin（支持 HMR 整页刷新）
   * - 生产环境：本应用渲染层入口（file://，归一化后比对；hash/query 与百分号编码差异不影响）
   */
  private isAllowedNavigation(targetUrl: string): boolean {
    try {
      if (process.env.NODE_ENV === 'development') {
        return DEV_ALLOWED_ORIGINS.includes(new URL(targetUrl).origin)
      }
      if (!targetUrl.startsWith('file://')) return false
      const entry = pathToFileURL(resolveRendererIndexPath()).toString()
      return normalizeFileUrl(targetUrl) === normalizeFileUrl(entry)
    } catch (error) {
      // 入口路径解析失败时 fail-closed：与 ipcSecurity 的来源判定同一口径。
      // 此前这里返回 true（"宁可少一层加固"），但导航放行意味着主窗口可以跳到
      // 任意 file:// 页面，而那个页面会继承 preload 暴露的完整特权桥。
      // 入口路径是纯字符串拼接，正常安装不会失败；真失败需按这条日志排查安装问题。
      logger.error('[WindowController] 导航判定无法解析入口路径，按 fail-closed 阻断:', error)
      return false
    }
  }

  public createWindow(): BrowserWindow {
    logger.info('[WindowController] Creating main window...')

    // 重置页面/IPC 就绪标记与等待重试链（窗口重建场景，避免沿用旧值/旧定时器）
    this.isPageLoaded = false
    this.isIpcReady = false
    if (this.pendingShowTimer) {
      clearTimeout(this.pendingShowTimer)
      this.pendingShowTimer = null
    }
    // 崩溃计数属于"这个窗口"：重建窗口应当是全新的计数，否则旧窗口的崩溃记录
    // 会把新窗口的第 1 次偶发崩溃直接推到对话框
    this.rendererCrashCount = 0
    if (this.crashCountResetTimer) {
      clearTimeout(this.crashCountResetTimer)
      this.crashCountResetTimer = null
    }

    // 完全移除应用菜单栏
    Menu.setApplicationMenu(null)

    // 窗口位置与大小记忆固定开启（设置页只展示、不允许修改）。
    // 不再读取 keepWindowState：旧配置里的 false 会让主进程首次启动就跳过恢复，
    // 仅靠渲染层强制 true 来不及。
    const savedState = this.store.get('windowState') as WindowState

    // 标题栏使用系统默认样式（如需自定义标题栏，可在此扩展 hidden/hiddenInset + overlay 配置）
    const titleBarStyle = 'default' as 'default' | 'hidden' | 'hiddenInset'

    let windowOptions: Electron.BrowserWindowConstructorOptions = {
      width: 1200,
      height: 800,
      minWidth: 800,
      minHeight: 600,
      show: false, // 不立即显示 - 由 AppLifecycle 控制
      autoHideMenuBar: false,
      center: !savedState, // 仅在没有保存状态时居中
      resizable: true,
      titleBarStyle,
      // 图标统一由 resolvePaths 解析（此前生产分支指向不存在的 dist/electron/build/Icon.ico）
      icon: resolveAppIconPath() ?? undefined,
      webPreferences: {
        preload: join(__dirname, '../preload.js'),
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false // 防止后台时性能降低
      }
    }

    // 如果可用，应用保存的边界
    if (savedState?.bounds) {
      const { bounds } = savedState

      // 验证边界是否在屏幕区域内
      if (this.isValidBounds(bounds)) {
        windowOptions = {
          ...windowOptions,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height
        }
        logger.debug('[WindowController] Restoring window bounds:', bounds)
      }
    }

    // 创建主窗口：新窗口必须先重置就绪/刷盘状态，否则重建窗口会继承旧窗口的标记
    this.closeFlushStarted = false
    this.isPageLoaded = false
    this.isIpcReady = false
    this.mainWindow = new BrowserWindow(windowOptions)

    // 恢复最大化/全屏状态
    if (savedState) {
      if (savedState.isMaximized) {
        this.mainWindow.maximize()
      }
      if (savedState.isFullScreen) {
        this.mainWindow.setFullScreen(true)
      }
    }

    this.setupEventHandlers()
    this.loadContent()

    return this.mainWindow
  }

  /**
   * 检查窗口边界是否有效（在屏幕区域内）
   */
  private isValidBounds(bounds: { x: number; y: number; width: number; height: number }): boolean {
    const displays = screen.getAllDisplays()

    // 检查窗口中心是否在任何显示器内
    const centerX = bounds.x + bounds.width / 2
    const centerY = bounds.y + bounds.height / 2

    return displays.some((display: Electron.Display) => {
      const { x, y, width, height } = display.bounds
      return centerX >= x && centerX < x + width &&
        centerY >= y && centerY < y + height
    })
  }

  private setupEventHandlers() {
    if (!this.mainWindow) return

    this.mainWindow.on('ready-to-show', () => {
      logger.debug('[WindowController] Window ready-to-show event')
      // 不在这里自动显示 - 让 AppLifecycle 控制显示时机

      // 初始化主题
      const settings = getSettings()
      const isDarkTheme = settings.theme === 'dark'
      this.setWindowTheme(isDarkTheme)

      // 只标记「首帧已渲染」；IPC 就绪要等渲染层的 app-ready，
      // 否则会向尚未注册监听的页面投递消息
      this.isPageLoaded = true
    })

    /**
     * 页面稳定运行一段时间后把崩溃计数归零。
     *
     * 计时器只在 did-finish-load 时启动：崩溃循环里每次重载都会重新计时，
     * 计时器永远走不完，计数只增不减，三个回合后落到人工对话框——正是要的行为。
     */
    this.mainWindow.webContents.on('did-finish-load', () => {
      if (this.crashCountResetTimer) clearTimeout(this.crashCountResetTimer)
      this.crashCountResetTimer = setTimeout(() => {
        this.crashCountResetTimer = null
        this.rendererCrashCount = 0
      }, CRASH_COUNT_RESET_MS)
    })

    // 拦截关闭事件 - 如果启用了托盘，隐藏而不是关闭
    this.mainWindow.on('close', (event) => {
      const settings = getSettings()
      const minimizeToTray = settings.minimizeToTray !== false
      // 设置里开了"最小化到托盘"不代表托盘真的创建成功（图标缺失、系统限制）。
      // 若此时仍拦下关闭把窗口藏起来，用户会同时失去托盘图标与任务栏入口：
      // 进程还在跑，却再也没有界面能回来，只能去任务管理器结束它。
      if (minimizeToTray && !this.isTrayActive() && !appState.isQuitting()) {
        logger.warn('[WindowController] 已启用最小化到托盘但托盘不可用：放行关闭，不隐藏窗口')
      }

      // 如果启用了托盘（且托盘确实存在）且不是真正退出应用
      if (minimizeToTray && this.isTrayActive() && !appState.isQuitting()) {
        event.preventDefault()
        this.hide()
        logger.info('[WindowController] Window hidden to tray')
        return
      }

      /**
       * 「关窗即退出」路径（minimizeToTray=false）：窗口一旦被销毁，
       * before-quit 里的 executeJavaScript 就再也触达不到渲染层，最后 ≤300ms 的
       * 合批记录（完成任务记录/时间记录）会随进程丢失。因此在销毁前先拦一次，
       * 刷完盘再真正销毁。
       *
       * isQuitting 为真说明退出链路正在走 before-quit（那里已经刷过一次），
       * 此时直接放行，避免重复刷盘与重复拦截。
       */
      if (!appState.isQuitting() && !this.closeFlushStarted) {
        event.preventDefault()
        this.closeFlushStarted = true
        this.hide() // 先隐藏：刷盘最长 2s，但用户应立刻看到窗口消失
        logger.info('[WindowController] 关窗即退出：先刷盘再销毁窗口')
        void this.flushRendererData().finally(() => {
          this.mainWindow?.destroy()
        })
      }
    })

    // 窗口获得焦点时读取剪贴板并推送给渲染层（用于智能检测下载链接）
    // 比渲染层的 visibilitychange/focus 事件更可靠，覆盖 Alt+Tab、托盘恢复等场景
    this.mainWindow.on('focus', () => {
      try {
        const text = clipboard.readText() || ''
        if (text && /^(https?|ftp|magnet):/i.test(text.trim()) && text.trim().length <= 2048) {
          this.mainWindow?.webContents.send('clipboard-url-detected', text.trim())
        }
      } catch {
        // 剪贴板读取失败，静默忽略
      }
    })

    // 渲染进程崩溃：记录并自动重载（最多 MAX_RENDERER_CRASH_RELOADS 次），避免用户只看到一个白屏窗口。
    // 计数是实例字段：重建窗口归零，页面稳定运行后由 did-finish-load 的计时器归零。
    this.mainWindow.webContents.on('render-process-gone', (_event, details) => {
      logger.error('[WindowController] Renderer process gone:', details.reason, details.exitCode)
      if (appState.isQuitting() || !this.mainWindow || this.mainWindow.isDestroyed()) return
      this.rendererCrashCount++
      if (this.rendererCrashCount <= MAX_RENDERER_CRASH_RELOADS) {
        setTimeout(() => {
          if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.reload()
        }, 1000)
      } else {
        const copy = rendererCrashCopy(runtimeMainLocale())
        void dialog.showMessageBox(this.mainWindow, {
          type: 'error',
          title: copy.title,
          message: copy.message,
          detail: copy.detail,
          buttons: [copy.restart, copy.close]
        }).then((result) => {
          if (result.response === 0) {
            // 走 app.quit() 而不是 app.exit(0)：exit 不触发 before-quit，下载引擎不会被优雅关闭——
            // 在 Windows 上等于强杀 aria2，会话来不及保存，重启后未完成任务丢失进度。
            // quit() 会先跑 before-quit 里的优雅关闭（保存会话 → shutdown → 等待进程退出）。
            app.relaunch()
            app.quit()
          }
        })
      }
    })
    this.mainWindow.on('unresponsive', () => {
      logger.warn('[WindowController] Window became unresponsive')
    })
    this.mainWindow.on('responsive', () => {
      logger.info('[WindowController] Window responsive again')
    })

    this.mainWindow.webContents.setWindowOpenHandler((details) => {
      // 只判协议等于给渲染层一个"打开任意站点"的能力，而渲染层里会出现取自远端的
      // 字符串（更新日志、插件注入的界面等）。因此与 IPC 的 open-external-url 通道
      // 共用同一份站点白名单；mailto 不指向网站，单独放行。
      try {
        const { protocol } = new URL(details.url)
        if (protocol === MAILTO_PROTOCOL || isAllowedExternalUrl(details.url)) {
          shell.openExternal(details.url)
        } else {
          logger.warn('[WindowController] Blocked openExternal for untrusted URL:', details.url)
        }
      } catch {
        logger.warn('[WindowController] Blocked openExternal for invalid URL:', details.url)
      }
      return { action: 'deny' }
    })

    /**
     * 阻断页面级导航：主窗口只允许停留在本应用自己的渲染层页面。
     *
     * 为什么必须挡：生产环境的 IPC 授权虽然已收紧为"与渲染层入口精确比对"，
     * 但纵深防御要求从源头就不让主窗口跑到别的页面上——例如把本地 HTML 文件拖进窗口，
     * 若导航成功，该页面就继承了 preload 暴露的完整特权桥。
     */
    this.mainWindow.webContents.on('will-navigate', (event, url) => {
      if (!this.isAllowedNavigation(url)) {
        event.preventDefault()
        logger.warn('[WindowController] Blocked navigation to:', url)
      }
    })

    // 本应用不使用 <webview>：直接阻断挂载，避免将来被引入时绕过上述导航限制
    this.mainWindow.webContents.on('will-attach-webview', (event) => {
      event.preventDefault()
      logger.warn('[WindowController] Blocked webview attachment')
    })

    // 保存窗口状态（防抖处理）
    this.setupWindowStatePersistence()
  }

  private setupWindowStatePersistence() {
    if (!this.mainWindow) return

    // 窗口状态记忆固定开启：不再读取 keepWindowState，旧配置里的 false 也照常保存

    let saveTimeout: NodeJS.Timeout | null = null
    // 最近一次在"正常态"下观测到的边界。最大化时 getBounds() 给的是最大化后的
    // 矩形（Windows 实测 {x:-7,y:-7,width:1552,height:832}），直接存下来会让
    // 用户点「向下还原」后再也回不到原来的尺寸。
    let lastNormalBounds: Electron.Rectangle | null = null

    const readNormalBounds = (): Electron.Rectangle | null => {
      try {
        return this.mainWindow?.getNormalBounds() ?? null
      } catch {
        // 平台不支持时个别版本会抛，拿不到就算了，交给缓存兜底
        return null
      }
    }

    const rememberNormalBounds = () => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return
      if (this.mainWindow.isMaximized() || this.mainWindow.isFullScreen()) return
      const bounds = this.mainWindow.getBounds()
      if (isPlausibleBounds(bounds)) lastNormalBounds = bounds
    }

    const saveWindowState = () => {
      if (!this.mainWindow) return

      const current = this.mainWindow.getBounds()
      const isMaximized = this.mainWindow.isMaximized()
      const isFullScreen = this.mainWindow.isFullScreen()
      const bounds = pickStoredBounds({
        current,
        lastNormal: lastNormalBounds,
        normalFromElectron: readNormalBounds(),
        isMaximized,
        isFullScreen
      })

      this.store.set('windowState', {
        bounds,
        isMaximized,
        isFullScreen
      })

      logger.debug('[WindowController] Window state saved:', { bounds, isMaximized, isFullScreen })
    }

    const debouncedSave = () => {
      if (saveTimeout) clearTimeout(saveTimeout)
      saveTimeout = setTimeout(saveWindowState, 500)
    }

    const rememberAndSave = () => {
      rememberNormalBounds()
      saveWindowState()
    }

    this.mainWindow.on('resize', () => {
      rememberNormalBounds()
      debouncedSave()
    })
    this.mainWindow.on('move', () => {
      rememberNormalBounds()
      debouncedSave()
    })
    this.mainWindow.on('maximize', rememberAndSave)
    this.mainWindow.on('unmaximize', rememberAndSave)
    this.mainWindow.on('enter-full-screen', rememberAndSave)
    this.mainWindow.on('leave-full-screen', rememberAndSave)
    // 窗口销毁时清理未触发的防抖保存，避免向已销毁窗口写入状态
    this.mainWindow.on('closed', () => {
      if (saveTimeout) clearTimeout(saveTimeout)
      if (this.pendingShowTimer) {
        clearTimeout(this.pendingShowTimer)
        this.pendingShowTimer = null
      }
      if (this.crashCountResetTimer) {
        clearTimeout(this.crashCountResetTimer)
        this.crashCountResetTimer = null
      }
      // 必须置空：否则 getMainWindow() 会一直返回已销毁的窗口，
      // macOS 的 activate 永远走 show() 分支而无法重建窗口
      this.mainWindow = null
    })
  }

  private loadContent() {
    if (!this.mainWindow) return

    logger.info('[WindowController] Loading content...')
    if (process.env.NODE_ENV === 'development') {
      logger.info('[WindowController] Loading development URL: http://localhost:5173')
      this.mainWindow.loadURL('http://localhost:5173').catch(err => {
        logger.error('[WindowController] Failed to load URL:', err)
      })
    } else {
      // 生产环境：唯一定位渲染层入口（路径口径见 electron/utils/resolvePaths.ts）
      const indexPath = resolveRendererIndexPath()
      logger.info('[WindowController] Loading production file from:', indexPath)
      this.mainWindow.loadFile(indexPath).catch(err => {
        logger.error('[WindowController] Failed to load file:', err)
        // 加载失败提示页面，避免用户看到空白窗口
        void this.mainWindow?.loadURL(
          'data:text/html,<html><body style="font-family:sans-serif;padding:40px;text-align:center"><h2>应用资源加载失败</h2><p>未找到 index.html，请重新安装应用。</p></body></html>'
        )
      })
    }
  }

  public getMainWindow(): BrowserWindow | null {
    return this.mainWindow
  }

  /**
   * 把主窗口从最小化/隐藏状态恢复到前台并聚焦。
   *
   * 单靠 show() 在 Windows 上不会解除最小化：托盘点击、通知点击或第二次启动唤醒时，
   * 用户只会看到任务栏图标闪一下、窗口仍是最小化状态。因此先 restore() 再 show()/focus()。
   */
  private revealWindow(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore()
    }
    this.mainWindow.show()
    this.mainWindow.focus()
  }

  public show() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // 已有等待内容就绪的重试链在跑，避免重复调用叠加多个 setTimeout 链
      if (this.pendingShowTimer) return
      // 等待内容加载完成（首帧）后再显示
      if (this.isPageLoaded) {
        // 每次显示窗口都会走到这里（托盘恢复/Alt+Tab 等），降级为 debug 避免刷屏
        logger.debug('[WindowController] Showing window (content ready)')
        this.revealWindow()
      } else {
        logger.debug('[WindowController] Waiting for content to be ready...')
        // 等待 ready-to-show 事件，最多重试 MAX_SHOW_RETRIES 次（10 秒），超时后强制显示
        let attempts = 0
        const showWhenReady = () => {
          this.pendingShowTimer = null
          // 窗口已销毁时终止重试
          if (!this.mainWindow || this.mainWindow.isDestroyed()) return
          if (this.isPageLoaded || attempts >= MAX_SHOW_RETRIES) {
            if (!this.isPageLoaded) {
              logger.warn('[WindowController] Timed out waiting for content, forcing show')
            }
            this.revealWindow()
          } else {
            attempts++
            this.pendingShowTimer = setTimeout(showWhenReady, SHOW_RETRY_INTERVAL)
          }
        }
        showWhenReady()
      }
    }
  }

  public hide() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.hide()
    }
  }

  public isVisible(): boolean {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return false
    }
    return this.mainWindow.isVisible()
  }

  /**
   * 设置任务栏进度条（Windows/macOS）。
   * @param progress 0-1 之间的进度值，-1 表示不确定状态，0 表示无进度（清除）
   * @param mode 'normal' | 'error' | 'paused' 进度条颜色模式
   */
  public setTaskbarProgress(progress: number, mode: 'normal' | 'error' | 'paused' = 'normal'): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return
    try {
      if (progress <= 0) {
        this.mainWindow.setProgressBar(-1) // 清除进度条
      } else {
        this.mainWindow.setProgressBar(Math.min(1, progress), { mode })
      }
    } catch {
      // 非所有平台都支持，忽略
    }
  }

  public setWindowTheme(isDark: boolean) {
    if (!this.mainWindow) return

    // 幂等：主题与当前值一致时直接返回。
    // 该入口被多处调用（窗口初始化、配置热更新、渲染层 IPC），
    // 避免重复设置与重复打印日志；且主题变化日志只在真正切换时输出一次。
    const target: 'dark' | 'light' = isDark ? 'dark' : 'light'
    if (nativeTheme.themeSource === target) return

    try {
      // 原生主题始终生效
      nativeTheme.themeSource = target
      logger.info(`[WindowController] Window theme set to ${target}`)
    } catch (error) {
      logger.error('[WindowController] Failed to set window theme:', error)
    }
  }
}
