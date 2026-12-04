import { app } from 'electron'
import type { BrowserWindow } from 'electron'
import { execFile } from 'child_process'
import * as path from 'path'
import type Store from 'electron-store'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { createLogger } from '../../utils/logger'
import { registerSecureHandler, registerSecureListener } from '../../utils/ipcSecurity'
import { isInsideDownloadRoot } from '../../utils/downloadPathPolicy'
// 主进程产物是 CJS，运行时无法解析 @/ 别名，必须用相对路径引入 src/shared
import { resolveBaseDownloadDir } from '../../../src/shared/fileCategories'
import type { WindowController } from '../WindowController'
import type { TrayController } from '../TrayController'
import type { Aria2Controller } from '../Aria2Controller'
import type { UpdateController } from '../UpdateController'
import type { PluginManager } from '../../services/pluginManager'
import type { PluginMarketService } from '../../services/pluginMarketService'
import type { HistoryDatabase } from '../../services/historyDatabase'
import type { ExtensionConnection } from '../../../src/shared/extensionVersion'
import type { ExtensionApiServer } from '../../services/extensionApiServer'
import type { StoreData } from '../../types/store'

// 路径判定辅助统一从这里取：域模块只依赖 shared，不再各自手写边界口径（历史上正是各处手写导致漂移）
export { isInsideDownloadRoot, resolveBaseDownloadDir }

// 本文件日志文案自带 [IpcController] 前缀（历史风格），故 scope 传空避免前缀重复
export const logger = createLogger('')

/** 允许通过 get/set-store-value 访问的 store 键白名单 */
export const ALLOWED_STORE_KEYS = new Set([
  'settings',
  'windowState',
  'taskSources'
])

/**
 * 系统代理探测目标（多候选）：PAC 脚本常按域名分流（国内直连/国外代理），
 * 单一目标的结果会失真，依次探测并取第一个非 DIRECT 的结果。
 */
export const PROXY_PROBE_URLS = [
  'http://www.msftconnecttest.com/connecttest.txt',
  'http://www.baidu.com/',
  'http://www.google.com/generate_204'
]

/**
 * 执行系统命令并等待其结束。
 *
 * 为什么不用 child_process 的 exec 那种"整条字符串走 shell"的形式：
 * 1) exec 的错误是**异步**投递到回调的，外层 try/catch 根本捕不到——
 *    关机/休眠失败时仍会返回 `{ success: true }`，用户以为已经生效
 *    （"下载完成后关机"失效却毫无提示）；
 * 2) 字符串形式要走 shell 解释。本模块全部调用点都是**字面量常量**
 *    （shutdown/osascript/systemctl，见下方各 handler），不存在用户输入参与拼接，
 *    但静态审查无法证明这一点——execFile + 数组参数不经 shell，
 *    从机制上杜绝"命令与参数被 shell 二次解释"的可能。
 */
export function runSystemCommand(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

/**
 * 各域注册函数拿到的上下文。
 *
 * 为什么传上下文而不是把依赖做成模块级单例：这些依赖（窗口/托盘/引擎/存储）由
 * IpcController 的构造参数决定，测试里也是逐个 mock 的；显式传参让"注册函数用了什么"
 * 在类型上就能读出来，也避免 ipc/ 下的模块反过来 import 控制器造成循环依赖。
 */
export interface IpcHandlerContext {
  windowController: WindowController
  trayController: TrayController
  aria2Controller: Aria2Controller
  updateController: UpdateController
  store: Store<StoreData>
  pluginManager: PluginManager
  pluginMarket: PluginMarketService
  /** 主窗口取值器（所有通道共用同一个闭包，与拆分前 this.windowRef 一致） */
  getMainWindow: () => BrowserWindow | null
  /** 浏览器扩展最近连接取值器，未注入时返回 null */
  getExtensionConnection: () => ExtensionConnection | null
  /** 扩展接口服务取值器（已配对扩展列表 / 撤销），未注入时返回 null */
  getExtensionApiServer: () => ExtensionApiServer | null
  /** 历史数据库所有权回交 facade（关闭时机在 IpcController.shutdown） */
  setHistoryDatabase: (database: HistoryDatabase | null) => void
  /** 历史数据库取值器（按 gid 查已保存任务的目录等），未注入时返回 null */
  getHistoryDatabase: () => HistoryDatabase | null
  /** 注册 invoke 通道：内部就是 ipcSecurity 的 registerSecureHandler，来源校验由它保证 */
  handle: typeof registerSecureHandler
  /** 注册单向通道（渲染层 → 主进程事件） */
  listen: typeof registerSecureListener
}

/**
 * 文件操作通道的路径边界：基础下载目录 + 调用方传入的任务目录。
 * 任务目录本身也必须位于基础下载目录内，避免渲染层借 taskDir 打开任意位置。
 */
export async function resolveAllowedFileRoots(ctx: IpcHandlerContext, taskDir?: unknown): Promise<string[]> {
  const baseDir = resolveBaseDownloadDir(getSettingsFresh() ?? undefined) || app.getPath('downloads')
  const roots = [path.resolve(baseDir)]
  if (typeof taskDir === 'string' && taskDir.trim() && path.isAbsolute(taskDir.trim())) {
    const candidate = path.resolve(taskDir.trim())
    if (await isInsideDownloadRoot(candidate, baseDir)) roots.push(candidate)
  }
  return roots
}

export async function isAllowedFileTarget(target: string, roots: string[]): Promise<boolean> {
  for (const root of roots) {
    if (await isInsideDownloadRoot(target, root)) return true
  }
  return false
}

/**
 * 告知渲染层「导入的引擎设置需要重启才能生效」。
 *
 * 走 config:changed 通道而不是新开 IPC：渲染层已有该订阅（useAppLifecycle），
 * 新增一种 key 即可，无需改动 preload 与类型声明。
 * 窗口未就绪时由 main.ts 在渲染层 ready 后补投（见 Aria2Controller.consumeEngineRestartNotice）。
 */
export function notifyEngineRestartRequired(ctx: IpcHandlerContext): void {
  const win = ctx.getMainWindow()
  if (!win || win.isDestroyed() || !ctx.windowController.isRendererContentReady()) return
  win.webContents.send('config:changed', { key: 'engine-restart-required', value: true })
}
