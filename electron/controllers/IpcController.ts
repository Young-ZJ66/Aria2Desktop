import { WindowController } from './WindowController'
import { TrayController } from './TrayController'
import { Aria2Controller } from './Aria2Controller'
import { UpdateController } from './UpdateController'
import Store from 'electron-store'
import { registerSecureHandler, registerSecureListener } from '../utils/ipcSecurity'
import { PluginManager } from '../services/pluginManager'
import { PluginMarketService } from '../services/pluginMarketService'
import { HistoryDatabase } from '../services/historyDatabase'
import type { ExtensionConnection } from '../../src/shared/extensionVersion'
import type { ExtensionApiServer } from '../services/extensionApiServer'
import type { StoreData } from '../types/store'
import { type IpcHandlerContext } from './ipc/shared'
import { registerAppHandlers } from './ipc/appHandlers'
import { registerFileHandlers } from './ipc/fileHandlers'
import { registerPersistedTasksHandlers } from './ipc/persistedTasksHandlers'
import { registerYtdlpHandlers } from './ipc/ytdlpHandlers'
import { registerPluginHandlers } from './ipc/pluginHandlers'

/**
 * IPC 通道注册入口（门面）。
 *
 * 历史原因：本类一度在这里实现了全部 150+ 个通道，单文件 1200 余行，
 * 任何一处改动都要在整份注册表里上下翻找。现在按域拆到 ./ipc/ 下：
 *   - shared.ts：公共上下文类型与跨域复用的辅助（路径判定、引擎重启提示、系统命令）
 *   - appHandlers.ts / fileHandlers.ts / persistedTasksHandlers.ts /
 *     ytdlpHandlers.ts / pluginHandlers.ts：各域通道
 * 本类只负责：持有各子控制器、组装上下文、按固定顺序调用各域的注册函数。
 *
 * 对外契约不变：构造签名、attachExtensionStatusProvider、shutdown、registerHandlers
 * 与全部通道名/返回值/错误文案都保持原样（渲染层与测试都依赖这些）。
 */
export class IpcController {
  private windowController: WindowController
  private trayController: TrayController
  private aria2Controller: Aria2Controller
  private updateController: UpdateController
  private store: Store<StoreData>
  private pluginManager: PluginManager
  private pluginMarket: PluginMarketService
  private historyDatabase: HistoryDatabase | null = null
  /** 浏览器扩展最近连接取值器：由 main 在构造扩展接口服务后注入（见 attachExtensionStatusProvider） */
  private extensionConnectionProvider: (() => ExtensionConnection) | null = null
  /** 扩展接口服务取值器：同样由 main 在构造扩展接口服务后注入（见 attachExtensionApiServerProvider） */
  private extensionApiServerProvider: (() => ExtensionApiServer) | null = null

  constructor(
    windowController: WindowController,
    trayController: TrayController,
    aria2Controller: Aria2Controller,
    store: Store<StoreData>
  ) {
    this.windowController = windowController
    this.trayController = trayController
    this.aria2Controller = aria2Controller
    this.updateController = new UpdateController(() => windowController.getMainWindow())
    this.store = store
    this.pluginManager = new PluginManager(store)
    this.pluginMarket = new PluginMarketService(this.pluginManager)
  }

  /**
   * 注入"扩展最近连接"的取值器。
   *
   * 为什么不在构造参数里给：扩展接口服务（ExtensionApiServer）需要本控制器已建好的
   * 引擎信息等依赖，构造顺序只能是先控制器、后服务；用注入避免把两者拧成循环依赖。
   */
  public attachExtensionStatusProvider(provider: () => ExtensionConnection): void {
    this.extensionConnectionProvider = provider
  }

  /** 注入扩展接口服务取值器（设置页「已配对扩展」列表与撤销用），注入时机与原因同上 */
  public attachExtensionApiServerProvider(provider: () => ExtensionApiServer): void {
    this.extensionApiServerProvider = provider
  }

  /** 关闭插件管理器与应用退出时的收尾（应用退出时调用） */
  public shutdown(): void {
    this.historyDatabase?.close()
    this.historyDatabase = null
    this.pluginManager.shutdown()
    this.updateController.stopScheduledCheck()
  }

  public registerHandlers() {
    // 上下文只组装一次：各域注册函数共用同一份引用，避免每条通道各建一个闭包
    // （历史上 windowRef 就是为此提取的）。顺序即注册顺序，保持与拆分前一致。
    const ctx = this.createHandlerContext()
    registerAppHandlers(ctx)
    registerFileHandlers(ctx)
    registerPersistedTasksHandlers(ctx)
    registerYtdlpHandlers(ctx)
    registerPluginHandlers(ctx)
    this.aria2Controller.registerIpcHandlers()
    this.pluginManager.loadAll()
    // 每日更新复查：托盘常驻的用户可能数天不重启，只靠启动检查会长期错过新版本
    this.updateController.startScheduledCheck()
  }

  /**
   * 供 ipcSecurity 工厂使用的窗口取值器。
   * 所有通道共用同一个闭包（与原先单个 validateSender 字段一致），
   * 且延迟到事件触发时才取主窗口——因此构造期 this.windowController 尚未赋值也无影响。
   */
  private windowRef = () => this.windowController.getMainWindow()

  /**
   * 组装各域模块的公共上下文。
   *
   * 用取值函数而不是直接传对象字段：historyDatabase 会在注册后被赋为实例（域模块
   * persistedTasksHandlers 里 new 出来），扩展状态取值器也是构造后才注入，
   * 直接传当前值会拿到 null 并在后续调用中一直是 null。
   */
  private createHandlerContext(): IpcHandlerContext {
    return {
      windowController: this.windowController,
      trayController: this.trayController,
      aria2Controller: this.aria2Controller,
      updateController: this.updateController,
      store: this.store,
      pluginManager: this.pluginManager,
      pluginMarket: this.pluginMarket,
      getMainWindow: this.windowRef,
      getExtensionConnection: () => this.extensionConnectionProvider?.() ?? null,
      getExtensionApiServer: () => this.extensionApiServerProvider?.() ?? null,
      setHistoryDatabase: (db: HistoryDatabase | null) => { this.historyDatabase = db },
      getHistoryDatabase: () => this.historyDatabase,
      // 直接转调 ipcSecurity：来源校验仍由工厂在结构上保证，域模块不自己拼校验逻辑
      handle: registerSecureHandler,
      listen: registerSecureListener
    }
  }
}
