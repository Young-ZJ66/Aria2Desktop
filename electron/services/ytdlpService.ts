/**
 * yt-dlp 集成服务（可选外部引擎）
 * 提供流媒体 URL 解析、格式提取和下载能力。
 *
 * 交付方式：**按需下载**。应用不随包携带 yt-dlp（单平台 20–40 MB，且站点改版后需频繁更新），
 * 首次进入流媒体页时由用户点一次按钮，从官方 GitHub Release 下载当前平台的构建产物，
 * 校验官方 SHA-256 后落到 userData。也可继续使用用户自行安装并加入 PATH 的版本。
 * 未安装时所有操作优雅降级（返回错误提示而非崩溃）。
 */

import { spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { app } from 'electron'
import { isPackagedApp } from '../utils/appEnv'
import { resolveYtdlpAsset } from '../utils/ytdlpAssets'
import { findSha256ForFile } from '../utils/sha256Sums'
import { computeFileSha256 } from '../utils/fileHash'
import { downloadToFile, fetchText, type DownloadProgress } from '../utils/downloader'
import { isNewerVersion } from '../utils/componentUpdate'
import { mainError } from '../utils/mainErrorCopy'
import type { MainErrorKey } from '../utils/mainErrorCopy'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import { createLogger } from '../utils/logger'
import { isSafeHttpUrl } from '../utils/ipcInputValidation'

const logger = createLogger('YtdlpService')

/** 错误文案跟随应用语言：这些串会直接显示在流媒体页/组件设置里 */
function ytdlpError(key: MainErrorKey, params?: Record<string, string | number>): string {
  return mainError(runtimeMainLocale(), key, params)
}

/** yt-dlp 官方 Release 的固定下载前缀（`latest` 会 302 到当前最新 tag） */
const RELEASE_BASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'

/** yt-dlp 元信息（精简版） */
export interface YtdlpVideoInfo {
  title: string
  url: string           // 实际媒体下载 URL
  ext: string           // 容器格式（mp4, mkv, webm 等）
  filesize: number | null
  format: string        // 格式描述
  formats: YtdlpFormat[]
  /** 直链下载时服务器要求的请求头（Referer/User-Agent 等），需原样交给 aria2 */
  httpHeaders: Record<string, string>
}

export interface YtdlpFormat {
  formatId: string
  ext: string
  resolution: string
  fps: number | null
  filesize: number | null
  vcodec: string
  acodec: string
  note: string
}

/** 播放列表条目（--flat-playlist 解析结果：只有 id/标题/时长，无逐条格式信息） */
export interface YtdlpPlaylistEntry {
  id: string
  title: string
  url: string
  /** 条目时长（秒）；flat 模式下部分站点不返回 */
  duration?: number
  /** 条目在列表中的 1 起序号（yt-dlp 的 playlist_index）：--playlist-items 按它选择条目 */
  index?: number
}

export interface YtdlpPlaylistInfo {
  title: string
  /** 返回的条目数（已按上限截断），即界面实际展示的数量 */
  count: number
  entries: YtdlpPlaylistEntry[]
  /** 存在无法还原直链的条目（url 用 id 占位）：界面据此提示将按序号下载 */
  hasPlaceholderUrls?: boolean
}

/** yt-dlp 可用性 + 自动安装能力（供流媒体页决定显示表单还是下载按钮） */
export interface YtdlpCheckResult {
  available: boolean
  version?: string
  error?: string
  /** 可执行文件来源：应用内下载 / 随包内置 / 系统 PATH */
  source?: 'downloaded' | 'bundled' | 'path'
  /** 当前平台是否支持自动下载 */
  installable: boolean
  /** 下载体积（MB），仅用于界面提示 */
  approxSizeMB?: number
}

export interface YtdlpInstallResult {
  success: boolean
  version?: string
  error?: string
}

/** 检查更新结果（与 ffmpeg 共用同一形状，便于界面复用） */
export interface YtdlpUpdateResult {
  success: boolean
  updateAvailable: boolean
  /** 版本是否可比较（未安装时为 false） */
  checkable: boolean
  currentVersion?: string
  latestVersion?: string
  error?: string
}

/** yt-dlp 官方 Release 元信息（GitHub API `latest` 会返回当前 tag） */
const RELEASE_API_LATEST = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'

export type YtdlpInstallProgress = DownloadProgress

interface ResolvedExecutable {
  command: string
  source: 'downloaded' | 'bundled' | 'path'
}

/** 并发保护：同一时刻只允许一个安装任务（重复点击直接复用进行中的 Promise） */
let installInFlight: Promise<YtdlpInstallResult> | null = null

/** 应用内下载的存放目录（与 aria2 配置同根的 userData） */
function downloadDir(): string {
  return path.join(app.getPath('userData'), 'yt-dlp')
}

/** 当前平台的可执行文件名（下载/内置/PATH 三种来源共用同一名字） */
function executableName(): string {
  return resolveYtdlpAsset(process.platform, process.arch)?.executable
    ?? (process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
}

/**
 * 解析实际要执行的路径。
 *
 * 优先级：应用内下载 > 随包内置（预留）> 系统 PATH。
 * 下载版优先是因为它是用户在应用里显式安装的；PATH 版作为未下载用户的回退。
 */
function resolveExecutable(): ResolvedExecutable {
  const name = executableName()
  const downloaded = path.join(downloadDir(), name)
  if (fs.existsSync(downloaded)) return { command: downloaded, source: 'downloaded' }

  if (isPackagedApp) {
    const bundled = path.join(process.resourcesPath, 'yt-dlp', name)
    if (fs.existsSync(bundled)) return { command: bundled, source: 'bundled' }
  }
  return { command: 'yt-dlp', source: 'path' }
}

/** 供 yt-dlp 下载模式复用：实际要执行的 yt-dlp 命令 */
export function getYtdlpExecutablePath(): string {
  return resolveExecutable().command
}

/** 检查 yt-dlp 是否可用（含来源与自动安装能力） */
export async function checkYtdlpAvailable(): Promise<YtdlpCheckResult> {
  const asset = resolveYtdlpAsset(process.platform, process.arch)
  const installable = Boolean(asset)
  const approxSizeMB = asset?.approxSizeMB
  const resolved = resolveExecutable()
  try {
    const version = (await execYtdlp(['--version'], resolved.command)).trim()
    return { available: true, version, source: resolved.source, installable, approxSizeMB }
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message : String(error),
      source: resolved.source,
      installable,
      approxSizeMB
    }
  }
}

/**
 * 检查 yt-dlp 是否有更新：GitHub Release 最新 tag 与本地版本比较。
 * 网络失败只返回错误，不影响已安装版本继续使用。
 */
export async function checkYtdlpUpdate(): Promise<YtdlpUpdateResult> {
  const status = await checkYtdlpAvailable()
  if (!status.available) {
    return {
      success: false,
      updateAvailable: false,
      checkable: status.installable,
      error: status.error || ytdlpError('ytdlp.notInstalled')
    }
  }
  const current = String(status.version || '').trim()
  try {
    const raw = await fetchText(RELEASE_API_LATEST, 512 * 1024)
    const data = JSON.parse(raw) as { tag_name?: string }
    const latest = String(data.tag_name || '').trim()
    if (!latest) {
      return {
        success: false,
        updateAvailable: false,
        checkable: true,
        currentVersion: current,
        error: ytdlpError('ytdlp.versionUnresolved')
      }
    }
    return {
      success: true,
      checkable: true,
      updateAvailable: current ? isNewerVersion(latest, current) : true,
      currentVersion: current,
      latestVersion: latest
    }
  } catch (error) {
    return {
      success: false,
      updateAvailable: false,
      checkable: true,
      currentVersion: current,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 下载并安装当前平台的 yt-dlp。
 *
 * 安全约束：**校验和缺失/不匹配一律拒绝安装**——下载的是将被执行的二进制，
 * 不能像普通资源那样"校验不了就先用了"。校验文件与二进制都来自官方 Release。
 */
export function installYtdlp(onProgress?: (progress: YtdlpInstallProgress) => void): Promise<YtdlpInstallResult> {
  if (installInFlight) return installInFlight
  installInFlight = performInstall(onProgress).finally(() => {
    installInFlight = null
  })
  return installInFlight
}

async function performInstall(
  onProgress?: (progress: YtdlpInstallProgress) => void
): Promise<YtdlpInstallResult> {
  const asset = resolveYtdlpAsset(process.platform, process.arch)
  if (!asset) {
    return { success: false, error: ytdlpError('ytdlp.platformUnsupported') }
  }

  const targetPath = path.join(downloadDir(), asset.executable)
  const tempPath = `${targetPath}.download`
  const backupPath = `${targetPath}.bak`
  let hadBackup = false
  let installed = false

  try {
    fs.mkdirSync(downloadDir(), { recursive: true })
    fs.rmSync(tempPath, { force: true })

    // 先取官方校验和：拿不到就停止，绝不安装未校验的可执行文件
    const sums = await fetchText(`${RELEASE_BASE}/SHA2-256SUMS`)
    const expected = findSha256ForFile(sums, asset.fileName)
    if (!expected) {
      return { success: false, error: ytdlpError('ytdlp.checksumMissing') }
    }

    await downloadToFile(`${RELEASE_BASE}/${asset.fileName}`, tempPath, onProgress)

    const actual = await computeFileSha256(tempPath)
    if (actual !== expected) {
      fs.rmSync(tempPath, { force: true })
      logger.warn(`yt-dlp 校验失败：期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`)
      return {
        success: false,
        error: ytdlpError('ytdlp.checksumMismatch', { expected: expected.slice(0, 12), actual: actual.slice(0, 12) })
      }
    }

    // 原子替换：Windows 的 rename 不能覆盖已存在文件，先把旧版本挪到备份位
    if (fs.existsSync(targetPath)) {
      fs.rmSync(backupPath, { force: true })
      fs.renameSync(targetPath, backupPath)
      hadBackup = true
    }
    // 注意：这里不能再 rm 掉 tempPath —— 它是刚下载并校验通过的安装包本体，
    // 删掉后紧接着的 rename 必然 ENOENT（回归自 f5416d0）。残留清理已在下载前做过。
    fs.renameSync(tempPath, targetPath)
    installed = true
    if (process.platform !== 'win32') fs.chmodSync(targetPath, 0o755)

    // 真正执行一次，确认不是"下载成功但跑不起来"（如 glibc 不兼容/被拦截）
    const version = (await execYtdlp(['--version'], targetPath)).trim()
    logger.info(`yt-dlp 安装完成: ${version}`)
    // 备份删不掉（Windows 上旧版 yt-dlp.exe 仍被进程占用，EBUSY/EPERM）时只记日志并保留：
    // 新版本已经装好并自检通过，不能因为清理失败而回滚；留下的备份会在下次安装前再清一次
    if (hadBackup) {
      try {
        fs.rmSync(backupPath, { force: true })
      } catch (backupError) {
        logger.warn('yt-dlp 旧版本备份删除失败，暂时保留:', backupError)
      }
    }
    return { success: true, version }
  } catch (error) {
    fs.rmSync(tempPath, { force: true })
    if (installed) {
      // 装了但验证失败：不要留下一个"存在却不可用"的文件，否则界面会一直判定异常
      fs.rmSync(targetPath, { force: true })
    }
    // 自检失败时恢复更新前的旧版本，避免一次失败更新把 yt-dlp 整个弄丢
    if (hadBackup && fs.existsSync(backupPath)) {
      try { fs.renameSync(backupPath, targetPath) } catch (restoreError) {
        logger.warn('yt-dlp 旧版本恢复失败:', restoreError)
      }
    }
    logger.warn('yt-dlp 安装失败:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 获取视频信息（标题、格式列表等） */
export async function getVideoInfo(url: string): Promise<{ success: boolean; info?: YtdlpVideoInfo; error?: string }> {
  if (!isSafeHttpUrl(url)) {
    return { success: false, error: 'Invalid URL' }
  }
  try {
    const args = [
      '--dump-json',
      '--no-download',
      '--no-warnings',
      '--no-playlist',
      url
    ]
    const output = await execYtdlp(args)
    const data = JSON.parse(output)

    const formats: YtdlpFormat[] = (data.formats || []).map((f: Record<string, unknown>) => ({
      formatId: String(f.format_id || ''),
      ext: String(f.ext || ''),
      resolution: String(f.resolution || 'audio only'),
      fps: f.fps as number | null || null,
      filesize: (f.filesize || f.filesize_approx) as number | null || null,
      vcodec: String(f.vcodec || 'none'),
      acodec: String(f.acodec || 'none'),
      note: String(f.format_note || '')
    }))

    // 选择最佳格式（优先有视频+音频的合并格式，其次最佳视频+音频）
    const bestUrl = data.url || ''
    const bestExt = data.ext || 'mp4'

    return {
      success: true,
      info: {
        title: data.title || data.fulltitle || 'Unknown',
        url: bestUrl,
        ext: bestExt,
        filesize: data.filesize || data.filesize_approx || null,
        format: data.format || `${bestExt} (best)`,
        formats,
        httpHeaders: normalizeHttpHeaders(data.http_headers)
      }
    }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 获取指定格式的直接下载 URL（同时返回该直链要求的请求头） */
export async function getFormatUrl(url: string, formatId: string): Promise<{ success: boolean; downloadUrl?: string; title?: string; ext?: string; httpHeaders?: Record<string, string>; error?: string }> {
  if (!isSafeHttpUrl(url)) {
    return { success: false, error: 'Invalid URL' }
  }
  // formatId 直接拼入 -f 参数：校验只允许 yt-dlp 合法格式标识字符，
  // 并显式拒绝以 "-" 开头的值——字符类本身允许 "-"，但那样的值会被 yt-dlp
  // 当成命令行选项（如 "--exec"），而不是 -f 的取值。
  if (!/^[A-Za-z0-9+._-]+$/.test(formatId) || formatId.startsWith('-')) {
    return { success: false, error: 'Invalid format id' }
  }
  try {
    const args = [
      '--dump-json',
      '--no-download',
      '--no-warnings',
      '--no-playlist',
      '-f', formatId,
      url
    ]
    const output = await execYtdlp(args)
    const data = JSON.parse(output)

    return {
      success: true,
      downloadUrl: data.url || '',
      title: data.title || 'Unknown',
      ext: data.ext || 'mp4',
      // Bilibili 等站点会对直链校验 Referer/User-Agent，缺了它们 aria2 会直接 403
      httpHeaders: normalizeHttpHeaders(data.http_headers)
    }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 播放列表条目上限：与界面滚动列表同量级；更大的列表（如"收藏夹全量"）截断后再展示 */
export const PLAYLIST_ENTRIES_LIMIT = 500

/**
 * 把 yt-dlp --flat-playlist -J 输出的 JSON 收敛为播放列表信息。
 * 纯函数（不依赖 spawn/fs），单独导出便于单测。
 *
 * 条目 URL 的还原顺序（flat 模式下很多站点只返回 id，不返回可访问链接）：
 * 1. entry.url 本身是完整 http(s) 链接 → 直接用；
 * 2. YouTube 列表 → 用 watch 页 URL 拼 id（yt-dlp 对 YT flat entry 常不给 url 字段）；
 * 3. 非 YouTube 站点保留 flat entry 的 url 字段原样（相对路径等，交给 yt-dlp 自己解析）；
 * 4. 全部缺失 → 用 id 占位并置 hasPlaceholderUrls，界面提示该列表只能按序号下载。
 */
export function mapPlaylistEntries(raw: unknown, playlistUrl: string): YtdlpPlaylistInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const rawEntries = (raw as { entries?: unknown }).entries
  if (!Array.isArray(rawEntries)) return null

  // 只有 YouTube 需要（也才可靠）用 watch?v=<id> 拼直链；其他站点的 id 形状各异
  let isYouTube = false
  try {
    const host = new URL(playlistUrl).hostname.toLowerCase()
    isYouTube = host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com'
      || host === 'music.youtube.com' || host === 'youtu.be'
  } catch {
    isYouTube = false
  }

  const entries: YtdlpPlaylistEntry[] = []
  let hasPlaceholderUrls = false
  for (const item of rawEntries.slice(0, PLAYLIST_ENTRIES_LIMIT)) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    // id 是 --playlist-items 选择与 URL 还原的唯一依据，缺失的条目无法下载，直接跳过
    const id = typeof entry.id === 'string' || typeof entry.id === 'number' ? String(entry.id) : ''
    if (!id) continue
    const title = typeof entry.title === 'string' && entry.title ? entry.title : id
    const rawUrl = typeof entry.url === 'string' && entry.url ? entry.url : ''
    const duration = typeof entry.duration === 'number' && Number.isFinite(entry.duration)
      ? entry.duration
      : undefined
    // 序号优先取 yt-dlp 的 playlist_index（过滤掉无效条目后数组位置会漂移，不能反推）
    const index = typeof entry.playlist_index === 'number' && Number.isFinite(entry.playlist_index)
      ? entry.playlist_index
      : undefined

    let url: string
    if (/^https?:\/\//i.test(rawUrl)) {
      url = rawUrl
    } else if (isYouTube) {
      url = `https://www.youtube.com/watch?v=${id}`
    } else if (rawUrl) {
      url = rawUrl
    } else {
      url = id
      hasPlaceholderUrls = true
    }
    entries.push({
      id,
      title,
      url,
      ...(duration !== undefined ? { duration } : {}),
      ...(index !== undefined ? { index } : {})
    })
  }

  if (entries.length === 0) return null
  const rawTitle = (raw as { title?: unknown }).title
  const title = typeof rawTitle === 'string' && rawTitle ? rawTitle : 'Unknown'
  return { title, count: entries.length, entries, hasPlaceholderUrls }
}

/** 获取播放列表信息（flat 模式：只拉列表元数据，不逐条解析视频详情，速度快） */
export async function getPlaylistInfo(url: string): Promise<{ success: boolean; info?: YtdlpPlaylistInfo; error?: string }> {
  // 与 getVideoInfo 同口径：只接受无凭据的 http(s) 链接（isSafeHttpUrl）
  if (!isSafeHttpUrl(url)) {
    return { success: false, error: 'Invalid URL' }
  }
  try {
    // -J 隐含 --simulate，不会真的开始下载；--flat-playlist 避免逐条解析（大列表能快一个量级）
    const args = ['--flat-playlist', '-J', '--no-warnings', url]
    // 大列表（YouTube 翻页）比单视频慢得多：60s 超时，与单视频 30s 区分
    const output = await execYtdlp(args, undefined, 60000)
    const info = mapPlaylistEntries(JSON.parse(output), url)
    if (!info) {
      return { success: false, error: ytdlpError('ytdlp.playlistEmpty') }
    }
    return { success: true, info }
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 收敛 yt-dlp 的 http_headers 为字符串字典。
 * 非字符串值一律丢弃（RPC/aria2 只接受 `Header: value` 形式的字符串）。
 */
function normalizeHttpHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {}
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value) headers[key] = value
  }
  return headers
}

/**
 * 执行 yt-dlp 命令并返回 stdout
 * 默认使用解析出的可执行文件（下载版/内置版/PATH），安装后校验可显式指定路径。
 */
function execYtdlp(args: string[], command = resolveExecutable().command, timeoutMs = 30000): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    // 超时看门狗（进程退出/报错时清理，避免正常完成后计时器残留）。
    // 默认 30s；播放列表解析涉及站点翻页，由调用方放宽（见 getPlaylistInfo）
    const watchdog = setTimeout(() => {
      proc.kill('SIGKILL')
      reject(new Error(ytdlpError('ytdlp.timeout')))
    }, timeoutMs)
    const clearWatchdog = () => clearTimeout(watchdog)

    let stdout = ''
    let stderr = ''

    proc.stdout?.on('data', (data) => { stdout += data.toString() })
    proc.stderr?.on('data', (data) => { stderr += data.toString() })

    proc.on('error', (err) => {
      clearWatchdog()
      if (err.message.includes('ENOENT')) {
        reject(new Error(ytdlpError('ytdlp.notDetected')))
      } else {
        reject(err)
      }
    })

    proc.on('exit', (code) => {
      clearWatchdog()
      if (code === 0) {
        resolve(stdout)
      } else {
        reject(new Error(stderr || `yt-dlp exited with code ${code}`))
      }
    })
  })
}
