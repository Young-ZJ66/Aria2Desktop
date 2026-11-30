/**
 * 浏览器扩展本地接口（打通方案 A 第 1 期）。
 *
 * 目的：让扩展不必自己"猜"——分类规则、文件名探测、重名处理等以后都由 App 决策，
 * 扩展只负责把链接交出去。本服务是这套协作的地基，先把「状态查询」跑通。
 *
 * 安全边界（四条缺一不可）：
 * - 只监听 127.0.0.1，不暴露到局域网；
 * - 必须带正确的 RPC 密钥（settings.aria2.secret），未配置密钥时接口整体不开；
 * - 拒绝 http(s) 网页来源（详见 utils/extensionApiCore 的判定注释）；
 * - 响应不带任何 CORS 头：网页即使知道地址也读不到内容。
 *
 * 另有一条**输入侧**约束：接口只收 url / fileName，且 fileName 会被净化到纯文件名
 * （`sanitizeDownloadFileName`）后才作为 aria2 的 `out` 下发——`out` 与 `dir` 同属
 * 注入面，未净化时 `../` 可让文件落到下载目录之外（已实测）。
 *
 * 可用性边界：接口只是增强能力，**启动失败（端口占用等）只记日志不影响应用其它功能**，
 * 扩展侧会自动回落到内置规则 + 直连 aria2。
 *
 * 结构说明（本次拆分）：本类只保留「进程内的生命周期 + 连接状态 + HTTP 传输」三件事，
 * 具体关注点分别落在 electron/services/extensionApi/ 下：
 * - routes.ts        路由表（顺序即安全语义：免密端点 → 鉴权闸门 → 方法/scope → 业务）
 * - pairing.ts       /api/pair 配对与用户确认链
 * - add.ts           链接解析（分类/探测/重名）与代建任务
 * - tasks.ts         /api/status、/api/tasks 与 aria2 任务控制
 * - stream.ts        流媒体（yt-dlp）任务的启动与控制
 * - mcpProtocol.ts   MCP JSON-RPC 分发
 * - mcpTools.ts      MCP 工具 → aria2 RPC 映射
 * - mcpResources.ts  MCP resource / prompt
 * - scope.ts         scope 闸门（路由与 MCP 共用）
 * - body.ts          JSON 请求体读取与大小限制
 * 拆分的理由：这些关注点之间没有任何共享状态，唯一的交集是「实例上的那一份连接状态」，
 * 因此保持状态在实例上、逻辑按关注点外移，既能一眼看清顺序，也不必改任何对外签名。
 */
import * as http from 'http'
import * as path from 'path'
import { app } from 'electron'
import { createLogger } from '../utils/logger'
import { getSettingsFresh } from '../utils/settingsAccessor'
import { ExtensionTokenStore, TOKEN_FILE_NAME } from '../utils/extensionTokenStore'
import {
  EXTENSION_API_HOST,
  EXTENSION_API_PORT,
  type ExtensionPairingInfo,
  type ExtensionTokenRecord
} from '../utils/extensionApiCore'
import {
  EMPTY_EXTENSION_CONNECTION,
  normalizeExtensionVersion,
  type ExtensionConnection
} from '../../src/shared/extensionVersion'
import type { StreamDownloadEvent } from './streamDownloadService'
import { handleExtensionRequest, type RouteHost } from './extensionApi/routes'

/** 提供给接口的数据源（由 main.ts 注入，避免服务反向依赖控制器，便于将来复用/测试） */
export interface ExtensionApiDeps {
  /** 应用版本（package.json 的 version） */
  getAppVersion: () => string
  /** 引擎进程状态 */
  getEngineProcessInfo: () => { isRunning: boolean; pid?: number }
  /**
   * 配对确认：弹出原生对话框让用户决定是否放行（/api/pair 的最后一道闸门）。
   * 这是**不带信息**的旧回调：仅在 confirmPairingWithInfo 未注入、且服务自带的
   * electron dialog 不可用（无 GUI 宿主）时兜底，此时弹窗文案才是固定提示语。
   * 正常路径下 showPairingDialog(info, scopes) 展示净化后的扩展名称 / ID / 来源与本次签发的 scope。
   * 返回 true 表示用户点击了"允许"。
   */
  confirmPairing: () => Promise<boolean>
  /**
   * 带信息的配对确认（D-06）。注入后优先于 confirmPairing：
   * 对话框里展示**净化过**的扩展名称 / ID / 来源，用户据此判断是不是自己装的那个扩展。
   * 未注入时服务自己用 electron dialog 展示（见 extensionApi/pairing 的 showPairingDialog）。
   */
  confirmPairingWithInfo?: (info: ExtensionPairingInfo) => Promise<boolean>
  /**
   * 把流媒体下载事件转发给主窗口。
   * 扩展发起的下载没有走渲染层的「流媒体页」，需要渲染层靠这些事件建立任务列表记录。
   */
  sendStreamEvent: (event: StreamDownloadEvent) => void
  /**
   * 用户级开关（设置页「扩展服务」）。未注入时视为启用；返回 false 时 apply() 会停止监听。
   * 真正的接线在 main.ts（由 root 统一接入），本服务只消费判定结果。
   */
  getServiceEnabled?: () => boolean
}

export class ExtensionApiServer {
  private server: http.Server | null = null
  private readonly logger = createLogger('ExtensionApi')
  /**
   * 最近一次成功鉴权的扩展调用。只存在内存里：应用重启后重新采集即可——
   * 扩展每次调用都带版本头，用户一操作就能补上，没必要落盘。
   */
  private extensionConnection: ExtensionConnection = { ...EMPTY_EXTENSION_CONNECTION }
  /** 上一次记过日志的版本，避免扩展频繁调用时同一行日志刷屏 */
  private loggedExtensionVersion: string | null = null
  /** 最近一次 start() 指定的端口，供 apply() 在条件变化后重新监听 */
  private requestedPort: number = EXTENSION_API_PORT
  /** 实际监听状态：监听是异步的，只有 listen 回调里才置 true */
  private listening = false
  /** token 存储（懒初始化：app.getPath 在 app ready 前不可用） */
  private tokenStore: ExtensionTokenStore | null = null

  constructor(private readonly deps: ExtensionApiDeps) {}

  /**
   * 已签发的扩展 token（只读副本，给设置页展示"已配对扩展"用）。
   * 刻意**不**返回 token 原文以外的东西做隐藏：设置页要能按扩展撤销，就必须能区分是哪一个。
   */
  listPairedExtensions(): Array<Omit<ExtensionTokenRecord, 'token'> & { tokenPreview: string }> {
    return this.store().list().map((record) => ({
      scopes: record.scopes,
      extensionId: record.extensionId,
      extensionName: record.extensionName,
      origin: record.origin,
      createdAt: record.createdAt,
      lastSeenAt: record.lastSeenAt,
      // 只给前 8 位：足够让用户分辨，又不足以在截图/日志里泄露完整凭据
      tokenPreview: record.token.slice(0, 8)
    }))
  }

  /** 撤销某个扩展的全部配对凭据（设置页"撤销"按钮），返回撤销条数 */
  revokeExtension(extensionId: string): number {
    const removed = this.store().revokeExtension(extensionId)
    if (removed > 0) this.logger.info('已撤销扩展 ' + extensionId + ' 的配对凭据（' + removed + ' 条）')
    this.apply()
    return removed
  }

  /** 撤销单枚 token（按值），返回是否撤销成功 */
  revokeToken(token: string): boolean {
    const removed = this.store().revoke(token)
    if (removed) this.apply()
    return removed
  }

  private store(): ExtensionTokenStore {
    if (this.tokenStore) return this.tokenStore
    let filePath = ''
    try {
      filePath = path.join(app.getPath('userData'), TOKEN_FILE_NAME)
    } catch (error) {
      // app 尚未 ready 或环境异常：退化成纯内存存储，本次会话内仍可配对
      this.logger.warn('无法定位 userData 目录，扩展配对记录仅保存在内存:', error)
    }
    this.tokenStore = new ExtensionTokenStore(filePath, this.logger)
    return this.tokenStore
  }

  /**
   * 当前是否具备监听条件（D-06）：
   * - 用户在设置页关掉了扩展服务 → 不监听；
   * - 既没有 RPC 密钥、也没有任何已签发 token → 无法鉴权，不监听
   *   （旧实现会照常监听然后对每个请求回 401，等于凭空多开一个可探测端口）。
   */
  private shouldListen(): boolean {
    if (this.deps.getServiceEnabled && !this.deps.getServiceEnabled()) return false
    if (getSettingsFresh()?.aria2?.secret) return true
    return this.store().list().length > 0
  }

  /** 接口是否正在监听（设置页据此显示"扩展服务已开启/关闭"） */
  isListening(): boolean {
    return this.server !== null && this.listening
  }

  /**
   * 按当前条件同步监听状态：条件满足且未监听则开始监听，否则停止。
   * 幂等，可在设置变更（密钥/开关）后随时调用。
   */
  apply(): void {
    if (this.shouldListen()) {
      if (!this.server) this.listen(this.requestedPort)
      return
    }
    if (this.server) {
      this.logger.info('扩展服务已停用（未启用或无可用凭据），停止监听本地接口')
      this.stop()
    }
  }

  /** 最近一次扩展连接（设置页据此提示"该更新扩展了"；返回副本，调用方改不动内部状态） */
  getExtensionConnection(): ExtensionConnection {
    return { ...this.extensionConnection }
  }

  /**
   * 记录扩展版本。
   *
   * 放在鉴权之后、任何已授权调用都能记：用户可能只点一次下载、从不打开扩展弹窗，
   * 若只在 /api/status 上记录，这类用户永远显示"未检测到扩展"。
   * 版本号来自扩展（外部输入），先过 normalizeExtensionVersion；
   * 旧版扩展不带该头，此时保留上次已知版本，只刷新时间。
   */
  private recordExtensionConnection(req: http.IncomingMessage): void {
    const header = req.headers['x-extension-version']
    const version = normalizeExtensionVersion(Array.isArray(header) ? header[0] : header)
    this.extensionConnection = {
      version: version ?? this.extensionConnection.version,
      lastSeenAt: Date.now()
    }
    if (version && version !== this.loggedExtensionVersion) {
      this.loggedExtensionVersion = version
      this.logger.info('扩展已连接（扩展 v' + version + '，App v' + this.deps.getAppVersion() + '）')
    }
  }

  /**
   * 启动接口；重复调用无副作用。
   *
   * 注意这里**不一定**会真的监听：监听与否交给 apply() 按当前条件判断
   * （D-06：用户关掉扩展服务、或既无 RPC 密钥也无已配对 token 时不应占端口）。
   */
  start(port: number = EXTENSION_API_PORT): void {
    this.requestedPort = port
    this.apply()
  }

  /**
   * 把实例按路由层需要的形状交出去。
   * 只做一次转型而不复制状态：token 仓库、监听状态、连接记录都必须与实例是同一份，
   * 否则"配对成功 → 立即生效"这条链会断在副本上。
   */
  private host(): RouteHost {
    return this as unknown as RouteHost
  }

  /** 真正开始监听（只在 apply() 判定条件满足时调用） */
  private listen(port: number): void {
    if (this.server) return

    const server = http.createServer((req, res) => {
      // 必须自己吞掉 handler 的所有异常：这里若让异常逃成「未处理的 Promise 拒绝」，
      // 主进程会按 Node 默认策略（--unhandled-rejections=throw）直接退出。
      // 触发门槛极低——请求目标写成 `http://[` / `//[` 时 new URL 就会抛错，
      // 而解析发生在鉴权之前，畸形请求**不需要密钥**即可打崩整个应用。
      // 因此失败一律就地转成 500，绝不外泄（其余功能也不受本次请求影响）。
      handleExtensionRequest(this.host(), req, res).catch((error: unknown) => {
        this.logger.error('接口请求处理异常:', error)
        if (res.headersSent) {
          res.end()
          return
        }
        try {
          this.send(res, 500, { ok: false, code: 'internal', error: 'Internal Error' })
        } catch {
          res.destroy()
        }
      })
    })

    // 请求行本身畸形（llhttp 解析失败）：直接断开，不进入业务逻辑
    server.on('clientError', (_error, socket) => {
      socket.destroy()
    })

    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        this.logger.warn('端口 ' + port + ' 已被占用，浏览器扩展本地接口未启动（扩展将回落到内置规则）')
      } else {
        this.logger.warn('浏览器扩展本地接口启动失败:', error)
      }
      this.server = null
      this.listening = false
    })

    server.listen(port, EXTENSION_API_HOST, () => {
      this.listening = true
      this.logger.info('浏览器扩展本地接口已启动: http://' + EXTENSION_API_HOST + ':' + port)
    })
    // 不阻止进程退出：接口不在应用的关键路径上
    server.unref()
    this.server = server
  }

  stop(): void {
    this.listening = false
    if (!this.server) return
    this.server.close()
    this.server = null
  }

  private send(res: http.ServerResponse, status: number, payload: unknown): void {
    // 故意不写 CORS 头：扩展凭 host_permissions 不受同源限制，
    // 而普通网页因此读不到任何响应内容
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    })
    res.end(JSON.stringify(payload))
  }
}
