import * as fs from 'fs'
import { shell } from 'electron'
import { applyCompletionRules } from '../../services/completionRuleService'
import { getLogFilePaths } from '../../utils/logger'
import { logger, type IpcHandlerContext } from './shared'

/**
 * 插件管理与应用日志通道。
 *
 * 插件市场（plugins-market-*）走 PluginMarketService，本地插件（plugins-*）走 PluginManager；
 * 日志类通道（get-logs-path / open-logs-dir / read-log-file / write-log）放在这里是因为
 * 它们服务于同一个使用场景——插件与设置出问题时要能直接看到 main.log。
 */
export function registerPluginHandlers(ctx: IpcHandlerContext): void {
  // 下载事件转发：aria2 的通知由渲染层的 WebSocket 收到，这里接过来喂给插件系统。
  // 入参逐项校验（IPC 边界不信任调用方），非法值一律丢弃。
  ctx.listen('download-event', (_event, kind: unknown, gid: unknown, name: unknown) => {
    if (kind !== 'downloadComplete' && kind !== 'downloadStart' && kind !== 'downloadError') return
    if (typeof gid !== 'string' || !gid) return
    ctx.pluginManager.emit(kind, { gid, name: typeof name === 'string' ? name : '' })
    // 完成动作规则：按 gid 反查文件列表后执行（异步，不阻塞 IPC 回调）。
    // 失败事件也要触发，否则 condition.status='error' 的规则永远没有入口。
    if (kind === 'downloadComplete' || kind === 'downloadError') void applyCompletionRules(gid)
  }, { getMainWindow: ctx.getMainWindow })

  // 失败态为 []（渲染层按数组消费）
  ctx.handle('plugins-list', () => ctx.pluginManager.getPlugins(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: []
  })

  ctx.handle('plugins-enable', (event, pluginId: string) => ({
    success: ctx.pluginManager.enable(pluginId)
  }), { getMainWindow: ctx.getMainWindow })

  ctx.handle('plugins-disable', (event, pluginId: string) => ({
    success: ctx.pluginManager.disable(pluginId)
  }), { getMainWindow: ctx.getMainWindow })

  ctx.handle('plugins-uninstall', (event, pluginId: string) => ({
    success: ctx.pluginManager.uninstall(pluginId)
  }), { getMainWindow: ctx.getMainWindow })

  // 插件目录：返回真实路径供渲染层展示；打开目录也由主进程完成
  // （渲染层此前用 '%APPDATA%/...' 提示文本直接调 open-path，环境变量未展开必然失败）
  ctx.handle('plugins-dir', () => ({
    success: true,
    path: ctx.pluginManager.getPluginDir()
  }), { getMainWindow: ctx.getMainWindow })

  ctx.handle('plugins-market-list', (_event, force?: unknown) => (
    ctx.pluginMarket.list(force === true)
  ), { getMainWindow: ctx.getMainWindow, failureValue: { success: false, plugins: [], error: 'FAILED' } })

  ctx.handle('plugins-market-install', async (_event, pluginId: string) => {
    if (typeof pluginId !== 'string') return { success: false, error: 'INVALID_ID' }
    return ctx.pluginMarket.install(pluginId)
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('plugins-open-dir', async () => {
    const dir = ctx.pluginManager.getPluginDir()
    try {
      // 目录正常情况下已由 PluginManager 创建，这里兜底防止被手动删除
      await fs.promises.mkdir(dir, { recursive: true })
      const error = await shell.openPath(dir)
      return error ? { success: false, error } : { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 应用自身日志（<userData>/logs/main.log）：报障时用户得把这个文件附上，
  // 但它藏在深层目录里。路径由主进程从 electron-log 解析，渲染层只负责展示与打开
  ctx.handle('get-logs-path', () => {
    const { file, dir } = getLogFilePaths()
    return { success: true, file, dir }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('open-logs-dir', async () => {
    const { dir } = getLogFilePaths()
    try {
      // 首次启动、尚未产生任何日志时目录可能还不存在
      await fs.promises.mkdir(dir, { recursive: true })
      const error = await shell.openPath(dir)
      return error ? { success: false, error } : { success: true, dir }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 读取应用日志末尾若干行，供设置里的「日志」页直接查看（无需用户自己去翻 userData）
  ctx.handle('read-log-file', async (_event, maxLines?: number) => {
    const { file } = getLogFilePaths()
    // 上限做硬限制：日志文件 5MB 轮转；只读取末尾 1MB，避免每 3 秒把整文件读进内存再 split
    const limit = Math.min(5000, Math.max(50, Number(maxLines) || 1000))
    const MAX_TAIL_BYTES = 1024 * 1024
    try {
      const handle = await fs.promises.open(file, 'r')
      try {
        const { size } = await handle.stat()
        const readSize = Math.min(size, MAX_TAIL_BYTES)
        const buffer = Buffer.alloc(readSize)
        const { bytesRead } = await handle.read(buffer, 0, readSize, size - readSize)
        let content = buffer.subarray(0, bytesRead).toString('utf8')
        const tailStartedMidFile = readSize < size
        // 从文件中间开始读时，第一行大概率是半截；丢掉这一行，避免界面出现残缺日志
        if (tailStartedMidFile) {
          const firstNewline = content.indexOf('\n')
          content = firstNewline >= 0 ? content.slice(firstNewline + 1) : ''
        }
        const all = content.split(/\r?\n/)
        // 文件通常以换行结尾，split 会多出一个空串，去掉以免界面上出现一条空白行
        if (all.length > 0 && all[all.length - 1] === '') all.pop()
        const lines = all.slice(-limit)
        return { success: true, path: file, lines, truncated: tailStartedMidFile || all.length > lines.length, totalLines: lines.length }
      } finally {
        await handle.close()
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      // 首次启动还没来得及写日志时文件不存在，视为空日志而不是错误
      if (code === 'ENOENT') return { success: true, path: file, lines: [], truncated: false, totalLines: 0 }
      return { success: false, path: file, lines: [], error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 渲染层写日志：设置变更等「用户意图」只有渲染层知道（主进程收到的是一整包
  // 合并后的设置，无法分辨用户到底改了哪一项），因此由渲染层算出真正变更的键，
  // 再经这个通道落到 main.log，供设置里的「日志」页直接查看。
  ctx.handle('write-log', (_event, level: unknown, message: unknown) => {
    if (typeof message !== 'string' || message.length === 0) return { success: false }
    const allowed = ['debug', 'info', 'warn', 'error'] as const
    const name = allowed.find((item) => item === level) ?? 'info'
    // 截断超长内容：日志是给人看的排查线索，不接受任意长度字符串撑爆日志文件
    logger[name](message.slice(0, 2000))
    return { success: true }
  }, { getMainWindow: ctx.getMainWindow })
}
