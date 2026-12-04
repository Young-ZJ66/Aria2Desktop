import { app, shell } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { probeDownloadFileName, resolveConflictingFileName } from '../../utils/downloadNameProbe'
import { isAllowedExternalUrl } from '../../utils/externalUrlCore'
import { undoDuplicatedSegment } from '../../utils/pathRepair'
import { isPathInside } from '../../utils/pathContainment'
import { callAria2Rpc } from '../../utils/aria2Rpc'
import { activeRpcOptions } from '../../utils/activeRpcConfig'
import { extractArchive } from '../../services/archiveService'
import { upnpService } from '../../services/upnpService'
import {
  isAllowedFileTarget,
  isInsideDownloadRoot,
  resolveAllowedFileRoots,
  resolveBaseDownloadDir,
  logger,
  type IpcHandlerContext
} from './shared'

/**
 * 取任务目录：先问引擎（aria2.tellStatus 的 dir）；引擎不认识这个 gid 时再查历史数据库。
 *
 * 引擎不认识的典型场景：应用重启后，已完成任务是从历史记录恢复的——aria2 的会话文件
 * 只保存未完成的下载（没开 force-save），已完成的不在引擎里。
 * 两处都没有就返回 null，由调用方如实报找不到。
 */
async function resolveTaskDir(ctx: IpcHandlerContext, gid: string): Promise<string | null> {
  try {
    const status = await callAria2Rpc({
      ...activeRpcOptions(getSettingsFresh()),
      method: 'aria2.tellStatus',
      params: [gid, ['dir']],
      timeoutMs: 5000
    }) as { dir?: unknown }
    const dir = typeof status?.dir === 'string' ? status.dir.trim() : ''
    if (dir) return dir
  } catch {
    // 引擎不通或任务已不在引擎里：退到历史记录
  }
  const recorded: unknown = ctx.getHistoryDatabase()?.getOne(gid)?.dir
  return typeof recorded === 'string' && recorded.trim() ? recorded.trim() : null
}

/**
 * 文件系统类通道（外部链接、定位/打开文件、目录探测、磁盘空间、UPnP、解压、删除）。
 *
 * 这些通道都要做「路径必须在下载目录内」的判定，判定辅助统一放在 shared.ts，
 * 保证各通道的口径只有一份（历史上正是各处手写导致判定漂移）。
 */
export function registerFileHandlers(ctx: IpcHandlerContext): void {
  /**
   * 打开外部链接（目前只用于设置页的「获取浏览器扩展」跳商店）。
   *
   * URL 由渲染层传入，所以校验必须在主进程：`shell.openExternal` 会把链接交给系统
   * 处理程序，等于把"打开任意站点、甚至唤起本机其它程序"的能力交给渲染层。
   * 判定口径（https + 站点白名单）在 utils/externalUrlCore，是可单测的纯逻辑。
   */
  ctx.handle('open-external-url', async (event, url: string) => {
    if (!isAllowedExternalUrl(url)) {
      // 只记协议不记原文：这是外部输入，拼进日志会带来日志注入与隐私问题
      const protocol = typeof url === 'string' ? (url.match(/^[a-z][a-z0-9+.-]*:/i)?.[0] ?? '(无协议)') : typeof url
      logger.warn('[IpcController] 已拦截非白名单外链，协议:', protocol)
      return { success: false, error: 'url_not_allowed' }
    }
    try {
      await shell.openExternal(url)
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('show-item-in-folder', async (event, filePath: string, taskDir?: string) => {
    try {
      if (typeof filePath !== 'string' || !filePath.trim()) return { success: false, error: 'Invalid path' }
      const normalizedPath = path.resolve(path.normalize(filePath.trim()))
      if (!fs.existsSync(normalizedPath)) return { success: false, error: 'Path not found' }
      if (!(await isAllowedFileTarget(normalizedPath, await resolveAllowedFileRoots(ctx, taskDir)))) {
        logger.warn('[IpcController] 拦截 show-item-in-folder：路径不在下载目录内')
        return { success: false, error: 'Path not allowed' }
      }
      shell.showItemInFolder(normalizedPath)
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  ctx.handle('open-in-explorer', async (event, filePath: string, taskDir?: string) => {
    try {
      if (typeof filePath !== 'string' || !filePath.trim()) return { success: false, error: 'Invalid path' }
      const normalizedPath = path.resolve(path.normalize(filePath.trim()))
      const roots = await resolveAllowedFileRoots(ctx, taskDir)
      if (!(await isAllowedFileTarget(normalizedPath, roots))) {
        logger.warn('[IpcController] 拦截 open-in-explorer：路径不在下载目录内')
        return { success: false, error: 'Path not allowed' }
      }
      if (fs.existsSync(normalizedPath)) {
        // 文件存在时在资源管理器中定位并选中它
        shell.showItemInFolder(normalizedPath)
        return { success: true }
      }
      // 文件尚未生成时，退化为打开其所在目录
      const dir = path.dirname(normalizedPath)
      if (fs.existsSync(dir)) {
        await shell.openPath(dir)
        return { success: true }
      }
      return { success: false, error: 'Path not found' }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 打开下载完成的文件（默认程序）。同样限制在下载目录内，且必须是已存在的普通文件。
  ctx.handle('open-file', async (event, filePath: string, taskDir?: string) => {
    try {
      if (typeof filePath !== 'string' || !filePath.trim()) return { success: false, error: 'Invalid path' }
      const normalizedPath = path.resolve(path.normalize(filePath.trim()))
      if (!(await isAllowedFileTarget(normalizedPath, await resolveAllowedFileRoots(ctx, taskDir)))) {
        logger.warn('[IpcController] 拦截 open-file：路径不在下载目录内')
        return { success: false, error: 'Path not allowed' }
      }
      const stat = await fs.promises.stat(normalizedPath).catch(() => null)
      if (!stat) return { success: false, error: 'Path not found' }
      if (!stat.isFile()) return { success: false, error: 'Only files can be opened' }
      const error = await shell.openPath(normalizedPath)
      return error ? { success: false, error } : { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })


  // 打开任务目录（"打开所在文件夹"各级受限通道都失败后的最后一手）。
  // 渲染层只传 gid：目录由主进程向引擎或历史记录查询得到，不接收渲染层给的路径。
  // 仍然只接受目录，拒绝把任意文件（尤其是 .exe/.bat/.lnk）交给系统默认程序执行；
  // 也不接受 UNC 路径，避免触发 SMB 凭据泄露。
  ctx.handle('open-task-dir', async (_event, gid: string) => {
    try {
      if (typeof gid !== 'string' || !/^[0-9a-fA-F]{16}$/.test(gid)) {
        return { success: false, error: 'Invalid gid' }
      }
      const dir = await resolveTaskDir(ctx, gid)
      if (!dir) return { success: false, error: 'Task directory not found' }
      const normalizedPath = path.normalize(dir)
      if (!path.isAbsolute(normalizedPath) || normalizedPath.startsWith('\\\\')) {
        return { success: false, error: 'Path not allowed' }
      }
      const stat = await fs.promises.stat(normalizedPath).catch(() => null)
      if (!stat) return { success: false, error: 'Path not found' }
      if (!stat.isDirectory()) return { success: false, error: 'Only directories can be opened' }
      const error = await shell.openPath(normalizedPath)
      return error ? { success: false, error } : { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }, { getMainWindow: ctx.getMainWindow })

  // 下载文件名探测：网盘直链/跳转链接的 URL 里没有文件名（如 /file/<hash>?...），
  // 自动分类与 aria2 的 out 都需要真实文件名——它只在服务器响应的 Content-Disposition 头里。
  // 渲染层在"智能识别不出分类"时调用；探测器内部自带超时，任何失败都返回空串（降级为原行为）。
  // 显式标注泛型：异步 handler + 字符串失败值，需要 R=Promise<string> 才能通过工厂的类型检查
  ctx.handle<[string], Promise<string>>(
    'download-probe-filename',
    async (_event, url) => await probeDownloadFileName(url),
    { getMainWindow: ctx.getMainWindow, failureValue: '' }
  )

  // 下载重名处理：continue=true 时 aria2 会把已存在的同名完整文件当作"可续传的同一任务"，
  // 大小一致就秒完成——auto-file-renaming 根本不会生效。渲染层提交前用它检查目标文件，
  // 存在且无 .aria2 控制文件时拿到带序号的空闲名字（浏览器风格），让重复下载得到一份新副本；
  // 存在 .aria2 控制文件说明上次下载被中断，保持原名让 aria2 正常续传。
  // dir 由渲染层传入：必须先按下载目录收口，否则这条通道就是「任意路径下某文件是否存在」
  // 的探测 oracle（渲染层只该看到下载目录内的重名情况）。
  ctx.handle<[string, string], Promise<{ fileName: string; conflict: boolean }>>(
    'resolve-download-conflict',
    async (_event, dir, fileName) => {
      if (typeof dir !== 'string' || !dir.trim() || typeof fileName !== 'string' || !fileName.trim()) {
        return { fileName: '', conflict: false }
      }
      const targetDir = path.resolve(path.normalize(dir.trim()))
      if (!(await isAllowedFileTarget(targetDir, await resolveAllowedFileRoots(ctx)))) {
        logger.warn('[IpcController] 拦截 resolve-download-conflict：目录不在下载目录内')
        return { fileName: '', conflict: false }
      }
      return await resolveConflictingFileName(targetDir, fileName.trim())
    },
    { getMainWindow: ctx.getMainWindow, failureValue: { fileName: '', conflict: false } }
  )

  // 磁盘剩余空间查询（渲染层新建任务提交前预检，见 utils/diskSpace.ts 的判定）。
  // 只读 statfs，只返回聚合数值（free/total 字节数），不泄露目录内容；
  // 非绝对路径 / 超长路径直接返回未知哨兵，statfs 失败（目录尚未创建等）同样回落——
  // 预检是尽力而为，不能因此阻塞正常任务。
  ctx.handle<[string], Promise<{ free: number; total: number }>>(
    'get-disk-free-space',
    async (_event, dir) => {
      if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.length > 4096) {
        return { free: -1, total: -1 }
      }
      try {
        const stats = await fs.promises.statfs(path.normalize(dir))
        return {
          free: Number(stats.bavail) * Number(stats.bsize),
          total: Number(stats.blocks) * Number(stats.bsize)
        }
      } catch {
        return { free: -1, total: -1 }
      }
    },
    { getMainWindow: ctx.getMainWindow, failureValue: { free: -1, total: -1 } }
  )

  // UPnP 端口映射状态查询与手动重映射（BT 设置页展示）
  ctx.handle<[], Promise<{ state: string; externalIp?: string; ports?: number[]; message?: string }>>(
    'get-upnp-status',
    async () => await Promise.resolve(upnpService.getStatus()),
    { getMainWindow: ctx.getMainWindow, failureValue: { state: 'error', message: 'unauthorized' } }
  )
  ctx.handle<[], Promise<{ state: string; externalIp?: string; ports?: number[]; message?: string }>>(
    'upnp-remap',
    async () => await upnpService.mapNow(),
    { getMainWindow: ctx.getMainWindow, failureValue: { state: 'error', message: 'unauthorized' } }
  )

  /**
   * 下载完成后自动解压（渲染层在任务完成时调用，仅在设置开启时触发）。
   *
   * 与 delete-files 同一套路径边界：压缩包必须落在用户配置的下载目录内，
   * 否则等于把"解压任意目录下的文件"能力交给了渲染层。
   * 具体格式支持与执行细节见 services/archiveService。
   */
  ctx.handle<[string], Promise<{ success: boolean; extracted: boolean; reason?: string; targetDir?: string }>>(
    'archive-extract',
    async (_event, filePath) => {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { success: false, extracted: false, reason: 'invalid_path' }
      }
      // 基础目录口径与新建任务/引擎默认目录一致：设置未配置时回落到系统「下载」目录
      //（aria2.conf 的 dir 默认值同样是 app.getPath('downloads')，否则全新配置下
      //  「自动解压 / 删除文件」会把所有路径都判为越界）
      const baseDir = resolveBaseDownloadDir(getSettingsFresh() ?? undefined) || app.getPath('downloads')
      const target = path.resolve(path.normalize(filePath.trim()))
      if (!baseDir || !(await isInsideDownloadRoot(target, baseDir))) {
        logger.warn('[IpcController] 拦截解压：路径不在下载目录内')
        return { success: false, extracted: false, reason: 'path_not_allowed' }
      }
      return await extractArchive(target)
    },
    { getMainWindow: ctx.getMainWindow, failureValue: { success: false, extracted: false, reason: 'Unauthorized' } }
  )

  ctx.handle('delete-files', async (event, filePaths: string[], taskDir?: string) => {
    // 允许删除文件的根目录集合：基础下载目录 + 调用方传入的任务实际目录
    // （任务可下载到非默认目录，按任务目录放宽白名单）
    // 走**直读**：此值参与安全判定，用户刚改完下载目录就点删除时不能用到旧值。
    // 基础目录口径与渲染层/扩展接口统一走 resolveBaseDownloadDir
    const settings = getSettingsFresh()
    const allowedRoots: string[] = []
    // 与 archive-extract 同一口径：设置未配置时用系统「下载」目录兜底
    const settingDir = resolveBaseDownloadDir(settings ?? undefined) || app.getPath('downloads')
    if (settingDir) allowedRoots.push(path.resolve(settingDir))
    // 未配置任何允许目录时拒绝所有删除操作，防止任意路径被删
    if (allowedRoots.length === 0) {
      logger.warn('[IpcController] Blocked deletion: no download dir configured')
      return { success: false, error: 'Download dir not configured' }
    }

    // 预解析符号链接并做大小写不敏感比较（Windows 文件系统大小写不敏感）
    const isWindows = process.platform === 'win32'
    // 返回路径的真实路径；路径不存在或 realpath 失败时保留原路径
    const realPathIfExists = async (p: string): Promise<string> => {
      try {
        return fs.existsSync(p) ? await fs.promises.realpath(p) : p
      } catch {
        return p
      }
    }
    const normalizedRoots = (await Promise.all(allowedRoots.map(realPathIfExists)))
      .map(real => (isWindows ? real.toLowerCase() : real))
    // 判定路径是否落在任一允许根目录下（下载目录就是盘符根时也不会误判）
    const isAllowed = (norm: string): boolean =>
      normalizedRoots.some(root => isPathInside(norm, root, false))

    // taskDir 由渲染进程传入，必须落在已配置下载目录的子树内，防止删除任意目录文件
    if (taskDir && taskDir.trim()) {
      const realTaskDir = await realPathIfExists(path.resolve(taskDir.trim()))
      const normTaskDir = isWindows ? realTaskDir.toLowerCase() : realTaskDir
      if (!isAllowed(normTaskDir)) {
        logger.warn(`[IpcController] Blocked taskDir outside allowed roots: ${realTaskDir}`)
        return { success: false, error: 'taskDir outside allowed root' }
      }
      // 校验通过后放宽白名单，允许删除该任务目录下文件
      allowedRoots.push(path.resolve(taskDir.trim()))
      normalizedRoots.push(normTaskDir)
    }

    const results: unknown[] = []
    for (const p of filePaths) {
      try {
        const normalized = path.resolve(path.normalize(p))

        // 校验文件路径是否在允许的目录范围内
        const target = await realPathIfExists(normalized)
        const normTarget = isWindows ? target.toLowerCase() : target
        if (!isAllowed(normTarget)) {
          logger.warn(`[IpcController] Blocked deletion of path outside allowed dirs: ${target}`)
          results.push({ path: p, success: false, error: 'Path outside allowed directory' })
          continue
        }

        // 删除时使用校验阶段的 realpath 目标（target），而非二次 path.normalize，
        // 减小 TOCTOU 窗口：符号链接在校验与被删之间被替换时，不会沿新链接删除目录外文件
        try {
          // 先 stat 确认存在：不存在时返回 Not found，而不是让 trashItem 抛出模糊错误
          await fs.promises.stat(target)
          // 移到系统回收站（Windows 回收站 / macOS 废纸篓 / Linux Trash），误删可恢复
          await shell.trashItem(target)
          results.push({ path: p, success: true })
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') {
            // aria2 偶尔上报"首层目录重复"的路径（如 D:\Downloads\Downloads\x）。
            // 只在原路径确实不存在时才用修正结果兜底：无条件改写会把用户真的放在
            // 同名子目录里的文件，删成上层目录里的另一个同名文件（见 utils/pathRepair.ts）。
            const repaired = undoDuplicatedSegment(target)
            const repairedReal = repaired ? await realPathIfExists(repaired) : null
            const repairedNorm = repairedReal
              ? (isWindows ? repairedReal.toLowerCase() : repairedReal)
              : null
            if (repairedReal && repairedNorm && isAllowed(repairedNorm)) {
              try {
                await fs.promises.stat(repairedReal)
                await shell.trashItem(repairedReal)
                logger.info(`[IpcController] 原路径不存在，已按修正后的路径删除: ${repairedReal}`)
                results.push({ path: p, success: true, repairedPath: repairedReal })
                continue
              } catch (repairErr) {
                if ((repairErr as NodeJS.ErrnoException).code !== 'ENOENT') throw repairErr
              }
            }
            // 文件本来就不在（下载失败时 aria2 可能一个字节都没写、或用户已经手动删过）：
            // 用户要的结果是"这个路径不存在"，此刻已经成立，因此算成功。
            // 早期这里返回失败，渲染层据此拒绝删除整个任务——下载失败的任务于是
            // 永远删不掉（"已删除 0/1 个任务"）。
            results.push({ path: p, success: true, missing: true })
          } else {
            throw statErr
          }
        }
      } catch (e) {
        results.push({ path: p, success: false, error: String(e) })
      }
    }
    return { success: true, results }
  }, { getMainWindow: ctx.getMainWindow })
}
