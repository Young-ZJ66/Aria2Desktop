import { app, BrowserWindow, shell } from 'electron'
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import * as https from 'https'
import * as crypto from 'crypto'
import { URL } from 'url'
// 版本比较已抽到 utils/version（纯函数，便于单测）
import { compareVersions } from '../utils/version'
// tag / 更新日志的解析是纯字符串判定，抽到 releaseFeed 后可按真实报文固化边界用例
import { extractReleaseNotes, parseStableTagFromLocation } from '../utils/releaseFeed'
import { isStaleUpdateFile } from '../utils/updateFiles'
// 安装包命名规则抽成纯函数：必须与 package.json 的 artifactName 逐字符一致，否则下载 404
import { updateArtifactFileName, updateArtifactUrl } from '../utils/updateArtifact'
import type { UpdatePlatform } from '../utils/updateArtifact'
import { downloadDelta, saveDeltaCache, discardDeltaCache } from '../services/deltaUpdater'
import { createLogger } from '../utils/logger'
import { isPackagedApp } from '../utils/appEnv'
import { mainError } from '../utils/mainErrorCopy'
// 安装包路径边界：downloadedPath 可从 update-state.json 读回，不能无条件信任
import { isPathInside } from '../utils/pathContainment'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'

// 本文件日志文案自带 [UpdateController] 前缀（历史风格），故 scope 传空避免前缀重复
const logger = createLogger('')

// 仓库信息与版本查询入口
const GITHUB_REPO = 'Young-ZJ66/Aria2Desktop'
// releases.atom 订阅源：普通网页接口，不受 GitHub API 配额（403 限流）影响
const RELEASES_ATOM_URL = `https://github.com/${GITHUB_REPO}/releases.atom`
// releases/latest 跳转地址：GitHub 保证它永远 302 到**最新非 pre-release** 的 tag 页
const RELEASES_LATEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest`
const MAX_REDIRECTS = 5

/** 已下载待安装更新的持久化文件名（存放在 app.getPath('userData') 下） */
const UPDATE_STATE_FILE_NAME = 'update-state.json'

export interface PersistedUpdateState {
  downloadedPath: string
  downloadedVersion: string
  notes: string
  savedAt: number
  /** 安装包下载时 release 未附带校验文件、未能验证完整性；旧版状态文件没有该字段，按已校验处理 */
  checksumUnavailable?: boolean
}

/**
 * 解析 update-state.json。纯函数、宽松校验：任何字段缺失/类型不符都返回 null，
 * 不让损坏的缓存文件阻塞更新检查（最坏情况只是重新下载）。
 */
export function parsePersistedUpdateState(raw: string): PersistedUpdateState | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return null
    const downloadedPath = parsed.downloadedPath
    const downloadedVersion = parsed.downloadedVersion
    if (typeof downloadedPath !== 'string' || !downloadedPath.trim()) return null
    if (typeof downloadedVersion !== 'string' || !downloadedVersion.trim()) return null
    return {
      downloadedPath,
      downloadedVersion: downloadedVersion.trim(),
      notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      savedAt: typeof parsed.savedAt === 'number' && Number.isFinite(parsed.savedAt) ? parsed.savedAt : 0,
      ...(parsed.checksumUnavailable === true ? { checksumUnavailable: true } : {})
    }
  } catch {
    return null
  }
}

/**
 * UpdateController - 检查更新流程：
 * 1. 通过 `releases/latest` 的 302 重定向获取最新稳定版 tag（服务端保证非 pre-release），
 *    再从 releases.atom 中按该 tag 匹配出更新日志（atom 按时间排序，最新条目可能是
 *    pre-release，不能按位置取第一条）；比对本地版本
 * 2. 发现新版本后按命名规则构造安装包下载地址并下载（优先差量、失败回落全量 + 断点续传，
 *    带进度推送）
 * 3. 点击"重启更新"后启动安装程序并退出应用，完成安装后自动重启新版
 *
 * 网络请求统一使用 Node 原生 https（手动跟随重定向），
 * 避免 Electron net.fetch（Chromium 网络栈）流式下载大文件时偶发的连接中断。
 * 不依赖 latest.yml / blockmap / GitHub API，不使用 electron-updater。
 * 状态通过 webContents.send('update:status', ...) 推送给渲染进程。
 */
export class UpdateController {
  private getWindow: () => BrowserWindow | null
  private downloadedPath: string = ''
  private downloadedVersion: string = ''
  /** 已下载的安装包是否未能通过 SHA-256 校验（release 未附带校验文件）：重启后复用时也要让弹窗再确认一次 */
  private downloadedChecksumUnavailable = false
  private persistedNotes: string = ''
  private persistedStateLoaded = false
  private isDownloading = false

  constructor(getWindow: () => BrowserWindow | null) {
    this.getWindow = getWindow
  }

  /** 持久化更新状态文件路径。必须惰性获取：控制器在 app ready 之前实例化，部分平台早期 getPath 不可用。 */
  private getUpdateStatePath(): string {
    return path.join(app.getPath('userData'), UPDATE_STATE_FILE_NAME)
  }

  /** 进程启动后首次检查/安装时恢复上次已下载的安装包信息（同一份 userData 跨启动有效）。 */
  private ensurePersistedUpdateState(): void {
    if (this.persistedStateLoaded) return
    this.persistedStateLoaded = true
    try {
      const statePath = this.getUpdateStatePath()
      if (!fs.existsSync(statePath)) return
      const state = parsePersistedUpdateState(fs.readFileSync(statePath, 'utf-8'))
      if (!state) {
        logger.warn('[UpdateController] 忽略损坏的更新状态文件:', statePath)
        return
      }
      if (!fs.existsSync(state.downloadedPath)) {
        // 临时目录可能被系统清理：状态文件一并清掉，避免每次启动都提示一个不存在的安装包
        logger.info('[UpdateController] 待安装安装包已不存在，清理过期更新状态:', state.downloadedPath)
        try { fs.unlinkSync(statePath) } catch { /* 清理失败不影响启动 */ }
        return
      }
      // 路径可能被外部改写：只接受系统临时目录内的安装包（与下载落点 app.getPath('temp') 一致），
      // 否则状态文件就变成「任意可执行文件的启动入口」
      if (!this.isInstallerPathAllowed(state.downloadedPath)) {
        logger.warn('[UpdateController] 忽略不在临时目录内的更新包路径，清理过期状态')
        try { fs.unlinkSync(statePath) } catch { /* 清理失败不影响启动 */ }
        return
      }
      this.downloadedPath = state.downloadedPath
      this.downloadedVersion = state.downloadedVersion
      this.downloadedChecksumUnavailable = state.checksumUnavailable === true
      this.persistedNotes = state.notes
      logger.info(`[UpdateController] 已恢复待安装更新状态: v${state.downloadedVersion}`)
    } catch (error) {
      logger.warn('[UpdateController] 读取更新状态文件失败（将重新检查）:', error)
    }
  }

  /** 下载成功后落盘，重启应用仍能识别“已有安装包待安装”。失败只记日志，不影响本次更新。 */
  private persistUpdateState(notes: string): void {
    if (!this.downloadedPath || !this.downloadedVersion) return
    try {
      const statePath = this.getUpdateStatePath()
      const state: PersistedUpdateState = {
        downloadedPath: this.downloadedPath,
        downloadedVersion: this.downloadedVersion,
        notes: notes || this.persistedNotes,
        savedAt: Date.now(),
        ...(this.downloadedChecksumUnavailable ? { checksumUnavailable: true } : {})
      }
      fs.mkdirSync(path.dirname(statePath), { recursive: true })
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf-8')
      this.persistedNotes = state.notes
    } catch (error) {
      logger.warn('[UpdateController] 持久化更新状态失败（不影响本次更新）:', error)
    }
  }

  /** 向主窗口推送更新状态 */
  private sendToRenderer(payload: unknown): void {
    const win = this.getWindow()
    if (win && !win.isDestroyed()) {
      win.webContents.send('update:status', payload)
    }
  }

  /** 检查更新（只检查不下载），供启动检查与设置页手动检查共用 */
  async checkForUpdates(): Promise<{
    success: boolean
    hasUpdate: boolean
    version?: string
    notes?: string
    /** 本次会话中该版本安装包是否已下载完成 */
    alreadyDownloaded?: boolean
    /** 已下载的待安装包未能验证完整性（release 未附带校验文件）：UI 安装前需再次确认 */
    checksumUnavailable?: boolean
    /** 该平台不支持应用内安装（macOS/Linux）：UI 改为引导去 Release 页 */
    manualDownload?: boolean
    error?: string
  }> {
    if (!isPackagedApp) {
      return { success: false, hasUpdate: false, error: 'Development mode does not support auto update' }
    }
    this.ensurePersistedUpdateState()
    try {
      const { tag, notes: fetchedNotes } = await this.fetchLatestReleaseInfo()
      // 持久化的 release notes 只作为兜底：atom 拉取失败时仍能在更新弹窗里展示上次拿到的说明
      const notes = fetchedNotes || this.persistedNotes
      const latestVersion = tag.replace(/^v/i, '')
      if (compareVersions(latestVersion, app.getVersion()) <= 0) {
        this.sendToRenderer({ state: 'not-available' })
        return { success: true, hasUpdate: false }
      }
      this.sendToRenderer({
        state: 'available',
        version: latestVersion,
        notes,
        // 定时复查（见 startScheduledCheck）只走推送不开弹窗返回值，渲染层需要这两项打开弹窗
        manualDownload: !UpdateController.AUTO_INSTALL_SUPPORTED
      })
      const alreadyDownloaded = this.downloadedVersion === latestVersion &&
        !!this.downloadedPath && fs.existsSync(this.downloadedPath)
      // 复用的安装包当初没校验过：标记随返回值带给调用方，并推给渲染层的更新弹窗再次确认
      const checksumUnavailable = alreadyDownloaded && this.downloadedChecksumUnavailable
      if (checksumUnavailable) {
        this.sendToRenderer({ state: 'downloaded', version: latestVersion, checksumUnavailable: true })
      }
      return {
        success: true,
        hasUpdate: true,
        version: latestVersion,
        notes,
        alreadyDownloaded,
        manualDownload: !UpdateController.AUTO_INSTALL_SUPPORTED,
        ...(checksumUnavailable ? { checksumUnavailable: true } : {})
      }
    } catch (error) {
      return { success: false, hasUpdate: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 启动时后台检查更新（只提醒，不下载），与 checkForUpdates 行为一致 */
  async checkForUpdatesOnStartup(): Promise<{
    success: boolean
    hasUpdate: boolean
    version?: string
    notes?: string
    alreadyDownloaded?: boolean
    manualDownload?: boolean
    error?: string
  }> {
    return this.checkForUpdates()
  }

  /** 下载最新版本安装包（带进度推送），由用户在更新弹窗中确认后调用。
    checksumUnavailable：安装包已下载但无校验文件可验证完整性（存量 Release 兼容） */
  async downloadUpdate(): Promise<{ success: boolean; error?: string; checksumUnavailable?: boolean }> {
    if (!isPackagedApp) {
      return { success: false, error: 'Development mode does not support auto update' }
    }
    // 非 Windows 平台不提供应用内安装：返回明确标记，渲染层据此引导用户去 Release 页
    if (!UpdateController.AUTO_INSTALL_SUPPORTED) {
      return { success: false, error: 'manual_download_required' }
    }
    if (this.isDownloading) {
      return { success: false, error: 'Download already in progress' }
    }
    // 占位必须发生在下面第一个 await 之前：否则并发调用都先卡在 fetchLatestReleaseInfo 上被同时放行，
    // 两路下载互相覆盖同一个 .download 文件（isDownloading 把守的前提是「同步占位」）
    this.isDownloading = true
    try {
      this.ensurePersistedUpdateState()
      const { tag, notes } = await this.fetchLatestReleaseInfo()
      const latestVersion = tag.replace(/^v/i, '')
      if (compareVersions(latestVersion, app.getVersion()) <= 0) {
        return { success: false, error: 'No update available' }
      }
      // 同版本已下载完成时直接复用，不重复下载。校验状态随复用结果一起带回：
      // 否则重启后弹窗不知道这个包当初没能校验，会不经确认直接安装
      if (this.downloadedVersion === latestVersion && this.downloadedPath && fs.existsSync(this.downloadedPath)) {
        this.persistUpdateState(notes)
        this.sendToRenderer({ state: 'downloaded', version: latestVersion, ...(this.downloadedChecksumUnavailable ? { checksumUnavailable: true } : {}) })
        return { success: true, ...(this.downloadedChecksumUnavailable ? { checksumUnavailable: true } : {}) }
      }

      const artifact = this.buildInstallerArtifact(latestVersion)
      const { checksumUnavailable } = await this.downloadInstaller(artifact.url, latestVersion, artifact.fileName)
      this.downloadedChecksumUnavailable = checksumUnavailable === true
      this.persistUpdateState(notes)
      // 推送也带上校验状态：更新弹窗在拿不到返回值的路径下同样能看到「未校验」
      this.sendToRenderer({ state: 'downloaded', version: latestVersion, ...(checksumUnavailable === true ? { checksumUnavailable: true } : {}) })
      return { success: true, checksumUnavailable }
    } catch (error) {
      // 失败原因通过返回值交给渲染层展示（附 GitHub 手动下载指引），不再推送 error 状态避免重复提示
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.isDownloading = false
    }
  }

  /**
   * 待安装包是否位于允许的目录（系统临时目录）。
   *
   * 下载落点固定是 app.getPath('temp')（见 downloadInstaller），这里不放大到「任意存在路径」，
   * 因为 restartAndInstall 会把该路径交给 shell.openPath 直接执行。
   */
  private isInstallerPathAllowed(candidate: string): boolean {
    if (!candidate) return false
    try {
      return isPathInside(path.resolve(candidate), path.resolve(app.getPath('temp')))
    } catch {
      // app 尚未就绪等异常：按拒绝处理（fail-closed）
      return false
    }
  }

  /** 重启更新：按平台启动安装程序/替换 AppImage，并退出应用 */
  async restartAndInstall(): Promise<{ success: boolean; error?: string }> {
    this.ensurePersistedUpdateState()
    // 纵深防御：即便 ensurePersistedUpdateState 被绕过，执行前再校验一次路径边界
    if (this.downloadedPath && !this.isInstallerPathAllowed(this.downloadedPath)) {
      logger.warn('[UpdateController] 拒绝启动临时目录之外的安装包:', this.downloadedPath)
      return { success: false, error: 'Installer path rejected' }
    }
    if (!this.downloadedPath || !fs.existsSync(this.downloadedPath)) {
      return { success: false, error: 'Installer not downloaded' }
    }
    try {
      // Linux AppImage：由脱离父进程的辅助脚本等待本进程退出后原子替换并重启。
      // 不能直接 shell.openPath(新 AppImage)——旧进程仍占用原文件，替换必然失败。
      if (process.platform === 'linux' && process.env.APPIMAGE) {
        await this.installAppImageUpdate()
        setTimeout(() => app.exit(0), 300)
        return { success: true }
      }
      const errMsg = await shell.openPath(this.downloadedPath)
      if (errMsg) {
        return { success: false, error: errMsg }
      }
      // 使用 app.exit() 而非 app.quit()：跳过 before-quit 中的 Aria2 优雅关闭（RPC shutdown + 等待退出），
      // 让进程立即退出。NSIS 安装程序会等待旧进程退出后才继续安装，
      // app.quit() 会触发耗时的优雅关闭导致安装程序与旧进程死锁。
      // 注意：这里既不保存会话也不停引擎 —— 都由调用方（restart-and-install handler）在安装前补齐：
      // 先 aria2.saveSession 落盘，再请求 aria2 关闭并等待进程退出/端口释放（见 engineShutdownService）。
      setTimeout(() => app.exit(0), 500)
      return { success: true }
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 生成并启动 AppImage 自替换脚本。
   * 脚本在应用退出后执行：把下载好的新 AppImage 复制到旧文件旁，原子 mv 覆盖，
   * 恢复可执行位并重新启动。任一步失败则直接启动下载目录中的新文件，避免应用“消失”。
   */
  private async installAppImageUpdate(): Promise<void> {
    const currentPath = process.env.APPIMAGE
    if (!currentPath) throw new Error('APPIMAGE environment is missing')
    await fs.promises.chmod(this.downloadedPath, 0o755)
    const scriptPath = path.join(app.getPath('temp'), 'aria2desktop-appimage-update.sh')
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    const script = [
      '#!/bin/sh',
      'set -u',
      `PID=${process.pid}`,
      `CURRENT=${quote(currentPath)}`,
      `NEXT=${quote(this.downloadedPath)}`,
      'while kill -0 "$PID" 2>/dev/null; do sleep 0.5; done',
      'if cp "$NEXT" "$CURRENT.new" 2>/dev/null && chmod +x "$CURRENT.new" 2>/dev/null && mv -f "$CURRENT.new" "$CURRENT" 2>/dev/null; then',
      '  "$CURRENT" >/dev/null 2>&1 &',
      'else',
      '  rm -f "$CURRENT.new" 2>/dev/null',
      '  "$NEXT" >/dev/null 2>&1 &',
      'fi'
    ].join('\n')
    await fs.promises.writeFile(scriptPath, script, { encoding: 'utf-8', mode: 0o755 })
    const child = spawn('/bin/sh', [scriptPath], { detached: true, stdio: 'ignore' })
    child.unref()
    logger.info('[UpdateController] AppImage 更新脚本已启动，等待应用退出后替换')
  }

  // ---------- 周期复查（P1） ----------
  // 本应用是托盘常驻型下载器，用户可能数天不重启；只在启动时检查一次，
  // 长驻用户会一直错过新版本。定时器放主进程而非渲染层：渲染层 reload/销毁会重置计时。
  private dailyCheckTimer: NodeJS.Timeout | null = null
  private static readonly DAILY_CHECK_MS = 24 * 60 * 60 * 1000

  /** 启动每日更新复查（重复调用无副作用）。由 IpcController.registerHandlers 挂载 */
  startScheduledCheck(): void {
    if (this.dailyCheckTimer) return
    this.dailyCheckTimer = setInterval(() => {
      // checkForUpdates 自带 isPackaged 守卫与错误消化；hasUpdate 时内部会推送 available
      this.checkForUpdates().catch((e) => {
        logger.warn('[UpdateController] Scheduled update check failed:', e)
      })
    }, UpdateController.DAILY_CHECK_MS)
    // 不阻止进程退出：检查器不在应用的关键路径上
    this.dailyCheckTimer.unref()
    logger.info('[UpdateController] 每日更新复查已启动')
  }

  /** 停止每日复查（应用退出时调用），避免定时器延迟进程退出 */
  stopScheduledCheck(): void {
    if (!this.dailyCheckTimer) return
    clearInterval(this.dailyCheckTimer)
    this.dailyCheckTimer = null
  }

  /**
   * 探测最新稳定版 tag。
   *
   * 为什么用 `releases/latest` 的 302 而不是继续解析 atom 的第一条：atom 按时间排序，
   * 只要发过 pre-release，第一条就是它——稳定版用户不应收到 beta，而按 beta tag 拼出的
   * 安装包地址也可能不存在，更新检查会变成"发现新版本 → 下载失败"。
   * GitHub 对 `releases/latest` 的定义就是"最新非 pre-release"，服务端过滤最可靠。
   *
   * 实测行为：HEAD 请求 → 302 → `Location: https://github.com/<repo>/releases/tag/v1.0.9`，
   * 一个请求头就拿到版本号，无需解析任何 HTML。
   */
  private fetchLatestStableTag(): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const req = https.request(this.buildRequestOptions(RELEASES_LATEST_URL, 'HEAD'), (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          const tag = parseStableTagFromLocation(res.headers.location)
          if (tag) {
            resolve(tag)
            return
          }
          reject(new Error('No release tag found in redirect Location'))
          return
        }
        res.resume()
        reject(new Error(`Unexpected status from releases/latest: ${res.statusCode}`))
      })
      req.setTimeout(15000, () => req.destroy(new Error('Update check timed out')))
      req.on('error', reject)
      req.end()
    })
  }

  /**
   * 获取最新稳定版的 tag 与更新日志。
   *
   * 版本号由 302 给出（见 fetchLatestStableTag）；日志从 atom 中**按 tag 匹配**提取——
   * 不能取第一条 entry（它可能是 pre-release）。atom 拿不到时日志为空串：
   * 日志只是展示信息，缺失不影响更新判断，这里降级而不是失败。
   */
  private async fetchLatestReleaseInfo(): Promise<{ tag: string; notes: string }> {
    const tag = await this.fetchLatestStableTag()

    let notes = ''
    try {
      const body = await this.fetchText(RELEASES_ATOM_URL)
      // 按 tag 精确匹配（不能取第一条 entry：它可能是 pre-release；也不能用 includes：
      // v1.1.0 是 v1.1.0-beta.1 的前缀）
      notes = extractReleaseNotes(body, tag)
      if (!notes) {
        logger.warn(`[UpdateController] atom 中未找到 tag ${tag} 的日志条目（可能已翻页），日志留空`)
      }
    } catch (error) {
      logger.warn('[UpdateController] Failed to fetch release notes (non-fatal):',
        error instanceof Error ? error.message : error)
    }

    return { tag, notes }
  }

  /**
   * 当前平台的安装包文件名与下载地址。
   *
   * 命名规则在 utils/updateArtifact 里（纯函数，由单测读 package.json 的 artifactName 反向校验）；
   * 这里只负责把 process.platform 归一到三类产物——未知平台按 Windows 处理，与历史行为一致。
   */
  private buildInstallerArtifact(version: string): { fileName: string; url: string } {
    const platform: UpdatePlatform =
      process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : 'win32'
    return {
      fileName: updateArtifactFileName(version, platform, process.arch),
      url: updateArtifactUrl(GITHUB_REPO, version, platform, process.arch)
    }
  }

  /**
   * 是否支持"应用内下载并安装"。
   *
   * - Windows：NSIS 安装包静默替换旧版本后自动重启；
   * - macOS：下载 dmg 并挂载，用户在标准安装窗口把应用拖入「应用程序」；
   * - Linux：仅 AppImage 支持自替换（下载后由辅助脚本在旧进程退出后替换并重启）；
   *   deb 版受系统包管理器限制，仍引导用户去 Release 页下载。
   */
  private static readonly AUTO_INSTALL_SUPPORTED = process.platform === 'win32' ||
    process.platform === 'darwin' ||
    (process.platform === 'linux' && !!process.env.APPIMAGE)

  /**
   * 下载安装包到临时目录（差量优先，失败回落全量），校验通过后转正。
   * 校验文件缺失时 resolve 携带 checksumUnavailable 标记（安装包保留，交由 UI 决定）。
   */
  private async downloadInstaller(url: string, version: string, fileName: string): Promise<{ checksumUnavailable?: boolean }> {
    // 临时文件名**固定**（不再带 Date.now()）：断点续传要求跨次重试能命中同一个文件
    const filePath = path.join(app.getPath('temp'), `${fileName}.download`)
    await this.cleanStaleDownloads(fileName)

    try {
      let checksumResult: { checksumUnavailable?: boolean } | undefined
      if (this.isDeltaCapable()) {
        try {
          // 差量：本地缓存着上次安装包时，只下载变化分块。块表用内容定义分块（CDC），
          // 实测相邻版本可复用约 94% 字节；收益不足 20% 或校验失败时自动回落全量。
          // 组装产物落在同一个 .download 路径，校验/转正/安装流程与全量完全一致；
          // 组装完仍走 verifyChecksum 全量校验——块表不是信任边界（见 deltaUpdater 的说明）
          const delta = await downloadDelta({
            installerUrl: url,
            newVersion: version,
            targetPath: filePath,
            onProgress: (percent, remoteBytes, totalSize) => {
              this.sendToRenderer({
                state: 'downloading',
                percent,
                // transferred 反映真实网络流量（差量的价值所在），total 用安装包体积，
                // 保证 UI 进度条语义连续
                transferred: remoteBytes,
                total: totalSize
              })
            }
          })
          logger.info(`[UpdateController] 差量下载完成：下载 ${(delta.remoteBytes / 1048576).toFixed(1)}MB，本地复用 ${(delta.savedBytes / 1048576).toFixed(1)}MB`)
          checksumResult = await this.verifyChecksum(filePath, url)
        } catch (error) {
          // 差量不可用（首次更新/无缓存/远端无块表/不值得）属常态而非错误：
          // 静默回落全量。半截产物必须清掉——否则全量的续传探测会把垃圾当有效前缀
          this.cleanupTempFile(filePath)
          logger.info('[UpdateController] 差量更新不可用，回落全量下载:',
            error instanceof Error ? error.message : error)
        }
      }

      if (!checksumResult) {
        checksumResult = await this.downloadWithRedirects(url, filePath, version, url, 0)
      }

      // 校验通过 → 转正（去 .download 后缀；restartAndInstall 启动的是这个正式名）
      const finalPath = path.join(app.getPath('temp'), fileName)
      await fs.promises.rename(filePath, finalPath)
      this.downloadedPath = finalPath
      this.downloadedVersion = version

      // 把本次安装包写入差量缓存，供**下次**更新做增量（约 100MB 常驻 userData/updates）。
      // 失败只记日志：缓存是纯优化，缺了下一次就走全量
      if (process.platform === 'win32') {
        void saveDeltaCache(finalPath, version, url).catch((e) =>
          logger.warn('[UpdateController] 写入差量缓存失败（不影响本次更新）:', e))
      }

      return checksumResult
    } catch (error) {
      // 任何失败清掉半截文件：损坏的前缀续传只会产出损坏的安装包，从头再来最稳
      this.cleanupTempFile(filePath)
      throw error
    }
  }

  /** 差量仅 Windows 全量安装链路可用：其余平台 downloadUpdate 已提前拦截，这里做双保险 */
  private isDeltaCapable(): boolean {
    return UpdateController.AUTO_INSTALL_SUPPORTED
  }

  /** 删除 temp 目录里**其它版本**的半截下载与已完成安装包（本版本的目标/续传文件不能删） */
  private async cleanStaleDownloads(keepFileName: string): Promise<void> {
    try {
      const dir = app.getPath('temp')
      const entries = await fs.promises.readdir(dir)
      const stale = entries.filter(name => isStaleUpdateFile(name, keepFileName))
      for (const name of stale) {
        await fs.promises.unlink(path.join(dir, name)).catch(() => { /* 清理失败不阻断下载 */ })
      }
    } catch {
      // 目录不可读等场景只影响清理，不影响下载本身
    }
  }

  /** 删除未完成的临时安装包（存在时才删，忽略权限等清理失败） */
  private cleanupTempFile(filePath: string): void {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
    } catch (error) {
      logger.warn('[UpdateController] Failed to clean temp installer:', error)
    }
  }

  /**
   * 全量下载（手动跟随重定向 + 断点续传），完成后就地做 SHA-256 校验。
   *
   * 续传机制：临时文件名固定（见 downloadInstaller），重试时若 .download 已有半截内容，
   * 发 `Range: bytes=N-` 从末尾继续。响应处理：
   * - 206 且 content-range 起点与本地一致 → 追加模式续传；
   * - 206 起点不一致（远端文件已变/CDN 缓存异常）→ 丢弃这次响应、删掉半截文件，不带 Range 从头重下一次；
   * - 200（服务器不支持 Range，或远端文件已变）→ 截断重下，从头开始；
   * - 其余状态码（204、缺 location 的 3xx 等）一律按下载失败处理，响应体不是安装包内容。
   * 校验失败的半截文件由调用方删除——绝不把损坏的前缀续成损坏的安装包。
   */
  private downloadWithRedirects(
    url: string,
    filePath: string,
    version: string,
    originalUrl: string,
    redirectCount: number,
    allowResume = true
  ): Promise<{ checksumUnavailable?: boolean }> {
    return new Promise((resolve, reject) => {
      if (redirectCount > MAX_REDIRECTS) {
        reject(new Error('Too many redirects'))
        return
      }

      // 断点续传起点：本地已有半截内容时从末尾继续（同步 stat，与创建写流的间隙不存在竞态——
      // 本应用同时只允许一个下载任务，isDownloading 在入口把守）
      // 作废重下（allowResume=false）一律从 0 开始：本地半截即使没删干净也不能当有效前缀
      let startOffset = 0
      if (allowResume) {
        try {
          startOffset = fs.existsSync(filePath) ? fs.statSync(filePath).size : 0
        } catch {
          startOffset = 0
        }
      }
      const rangeHeaders: Record<string, string> = {}
      if (startOffset > 0) rangeHeaders.Range = `bytes=${startOffset}-`

      let discarded = false
      const req = https.request(this.buildRequestOptions(url, 'GET', rangeHeaders), (res) => {
        // 手动跟随重定向（GitHub 资产下载会 302 到 CDN），Range 头在下一跳继续携带
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          const nextUrl = new URL(res.headers.location, url).toString()
          this.downloadWithRedirects(nextUrl, filePath, version, originalUrl, redirectCount + 1, allowResume)
            .then(resolve)
            .catch(reject)
          return
        }

        // 只有 200 与 206 携带安装包内容：204、缺 location 的 3xx 等若落到「按全量处理」分支，
        // 空响应体/错误页会被当成完整安装包写盘
        if (!res.statusCode || (res.statusCode !== 200 && res.statusCode !== 206)) {
          res.resume()
          reject(new Error(`Download failed: ${res.statusCode}`))
          return
        }

        // 206 = 服务器接受了续传；200 一律按全量处理
        let resumed = false
        const contentRange = String(res.headers['content-range'] ?? '')
        if (res.statusCode === 206) {
          const rangeMatch = /^bytes (\d+)-/.exec(contentRange.trim())
          const rangeStart = rangeMatch ? Number(rangeMatch[1]) : NaN
          // 续传成立：本地有半截，且远端正好从末尾开始
          resumed = startOffset > 0 && rangeStart === startOffset
          // 没带 Range 却回了从 0 开始的 206：内容是完整的，按全量处理即可；其余对不上的都是残缺内容
          const mismatched = !resumed && !(startOffset === 0 && rangeStart === 0)
          if (mismatched) {
            if (!allowResume) {
              // 已经不带 Range 重下过一次，远端仍回一个起点不对的 206：按失败处理，不把残缺内容写成安装包
              res.resume()
              reject(new Error(`Unexpected Content-Range: ${contentRange}`))
              return
            }
            // 起点与本地不一致（远端文件已变/CDN 缓存层异常）：本地半截已作废。
            // 丢弃这次响应、删掉半截文件后不带 Range 从头重下一次
            discarded = true
            res.destroy()
            this.cleanupTempFile(filePath)
            this.downloadWithRedirects(url, filePath, version, originalUrl, redirectCount, false)
              .then(resolve)
              .catch(reject)
            return
          }
        }
        startOffset = resumed ? startOffset : 0

        // 总大小：206 的 content-length 是"剩余字节"，真实总量在 content-range 的 /total 里
        let total = 0
        if (res.statusCode === 206) {
          const totalMatch = /\/(\d+)$/.exec(contentRange)
          total = totalMatch ? Number(totalMatch[1]) : 0
        } else {
          total = Number(res.headers['content-length'] || 0)
        }

        // 追加（'a'）或截断（'w'）由续传是否成立决定；收到响应头才开流，避免先创建后推翻
        const baseOffset = resumed ? startOffset : 0
        const fileStream = fs.createWriteStream(filePath, { flags: resumed ? 'a' : 'w' })
        let received = baseOffset
        let failed = false

        // 磁盘满、权限不足等写盘失败也要终止下载并退出 Promise，避免永久挂起
        fileStream.on('error', (err) => {
          failed = true
          res.destroy()
          fileStream.destroy()
          reject(err)
        })

        res.on('data', (chunk: Buffer) => {
          if (failed) return
          received += chunk.length
          if (!fileStream.write(chunk)) {
            res.pause()
            fileStream.once('drain', () => res.resume())
          }
          if (total > 0) {
            this.sendToRenderer({
              state: 'downloading',
              percent: Math.min(100, Math.round((received / total) * 100)),
              transferred: received,
              total
            })
          }
        })

        res.on('end', () => {
          if (failed) return
          fileStream.end(() => {
            // 写盘完成后校验 SHA-256（release 附带 .sha256 时强制校验；
            // 缺失时 resolve 携带 checksumUnavailable，由 UI 提示并让用户显式决定）
            this.verifyChecksum(filePath, originalUrl)
              .then(resolve)
              .catch(reject)
          })
        })

        res.on('error', (err) => {
          fileStream.destroy()
          reject(err)
        })
      })

      // 30 秒内无数据视为超时，避免长时间无响应
      req.setTimeout(30000, () => req.destroy(new Error('Download timed out')))
      // 主动丢弃响应（206 起点不一致）后 socket 被销毁可能再冒出连接错误：
      // 结果已交给重下的那次请求，这里不能再反向结算
      req.on('error', (err) => {
        if (discarded) return
        reject(err)
      })
      req.end()
    })
  }

  /**
 * 校验安装包 SHA-256：
 * - release 附带 `${url}.sha256` 时强制比对，不匹配/格式异常则拒绝安装（安全红线，不放开）；
 * - 校验文件缺失或获取失败（404/网络错误）时返回 { checksumUnavailable: true }，
 *   不自动安装也不删除已下载的安装包，交由渲染层提示用户后由其显式决定是否安装
 *   （用于兼容尚未附带校验文件的存量 Release）。
 */
  private async verifyChecksum(installerPath: string, originalUrl: string): Promise<{ checksumUnavailable?: boolean }> {
    let sha256Text: string | null = null
    try {
      sha256Text = await this.fetchText(`${originalUrl}.sha256`)
    } catch (error) {
      logger.warn('[UpdateController] Checksum file unavailable, installer left unverified:',
        error instanceof Error ? error.message : error)
      return { checksumUnavailable: true }
    }
    if (!sha256Text) {
      return { checksumUnavailable: true }
    }
    // 兼容 "hash  filename" 与纯 hash 两种格式
    const expected = sha256Text.trim().split(/\s+/)[0].toLowerCase()
    // 格式异常（非 64 位 hex）时拒绝校验，防止攻击者构造格式异常的 sha256 文件绕过完整性校验
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      throw new Error(mainError(runtimeMainLocale(), 'update.checksumFormat'))
    }
    const actual = await this.computeSha256(installerPath)
    if (actual !== expected) {
      // 校验失败时顺手清掉差量缓存：本地底版损坏/被篡改是常见成因，
      // 不清的话下次差量会再次拼出同一个坏包（自愈优先于保留缓存）
      await discardDeltaCache()
      throw new Error(
        mainError(runtimeMainLocale(), 'update.checksumMismatch', {
          expected: expected.slice(0, 12),
          actual: actual.slice(0, 12)
        })
      )
    }
    logger.info('[UpdateController] Installer checksum verified')
    return {}
  }

  /**
   * 流式计算文件 SHA-256。
   * 安装包 100MB 级，readFileSync 整包读入会占用大内存并同步阻塞主进程事件循环
   * （校验期间 UI 冻结、IPC 无响应），故必须流式分块计算。
   */
  private computeSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256')
      const stream = fs.createReadStream(filePath)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(hash.digest('hex')))
    })
  }

  /** GET 文本（用于拉取 .sha256）。GitHub 资产会 302 到 CDN，需手动跟随重定向，
    否则 302 空响应体会被误判为"无校验文件" */
  private fetchText(url: string, redirectCount = 0): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const fail = (err: unknown) => {
        reject(err instanceof Error ? err : new Error(String(err)))
      }
      const req = https.request(this.buildRequestOptions(url), (res) => {
        // 手动跟随重定向（releases/download 资产会 302 到 release-assets CDN）
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          if (redirectCount >= MAX_REDIRECTS) {
            fail(new Error('Too many redirects'))
            return
          }
          const nextUrl = new URL(res.headers.location, url).toString()
          this.fetchText(nextUrl, redirectCount + 1).then(resolve).catch(fail)
          return
        }

        if (!res.statusCode || res.statusCode >= 400) {
          res.resume()
          fail(new Error(`Fetch failed: ${res.statusCode}`))
          return
        }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
        res.on('error', (err) => fail(err))
      })
      req.setTimeout(15000, () => req.destroy(new Error('Fetch checksum timed out')))
      req.on('error', (err) => fail(err))
      req.end()
    })
  }

  /** 构造 https 请求选项（method 默认 GET；差量下载等场景需要自定义 headers 见各调用处） */
  private buildRequestOptions(url: string, method: 'GET' | 'HEAD' = 'GET', extraHeaders: Record<string, string> = {}): https.RequestOptions {
    const parsed = new URL(url)
    return {
      hostname: parsed.hostname,
      port: parsed.port || 443,
      path: parsed.pathname + parsed.search,
      method,
      headers: { 'User-Agent': 'Aria2Desktop-Update', ...extraHeaders }
    }
  }
}
