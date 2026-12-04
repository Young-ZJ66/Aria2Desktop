/**
 * ffmpeg 按需安装服务（流媒体合并音视频时使用）。
 *
 * 交付方式与 yt-dlp 一致：不随安装包分发（单平台 65–157 MB），
 * 首次需要合并音轨时由用户点一次按钮，下载官方 FFmpeg-Builds 构建产物，
 * 校验官方 `checksums.sha256` 后解压到 userData。系统 PATH 中已有 ffmpeg 时直接复用。
 *
 * macOS 没有官方自动构建，保留 PATH / Homebrew 安装方式（界面给出指引）。
 */

import { spawn } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { app } from 'electron'
import { resolveFfmpegAsset } from '../utils/ffmpegAssets'
import { findSha256ForFile } from '../utils/sha256Sums'
import { downloadToFile, fetchText, type DownloadProgress } from '../utils/downloader'
import { ffmpegBuildDate, formatDateStamp, isoToDateStamp } from '../utils/componentUpdate'
import { computeFileSha256 } from '../utils/fileHash'
import { extractArchiveTo } from './archiveService'
import { mainError } from '../utils/mainErrorCopy'
import type { MainErrorKey } from '../utils/mainErrorCopy'
import { runtimeMainLocale } from '../utils/mainLocaleRuntime'
import { createLogger } from '../utils/logger'

const logger = createLogger('FfmpegService')

/** 错误文案跟随应用语言：这些串会直接显示在组件设置里 */
function ffmpegError(key: MainErrorKey, params?: Record<string, string | number>): string {
  return mainError(runtimeMainLocale(), key, params)
}

/** FFmpeg-Builds 官方 Release（`latest` 指向当前滚动构建） */
const RELEASE_BASE = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest'

export interface FfmpegCheckResult {
  available: boolean
  version?: string
  error?: string
  source?: 'downloaded' | 'path'
  /** 当前平台是否支持自动安装 */
  installable: boolean
  approxSizeMB?: number
}

export interface FfmpegInstallResult {
  success: boolean
  version?: string
  error?: string
}

/** 检查更新结果（与 yt-dlp 同一形状，便于界面复用） */
export interface FfmpegUpdateResult {
  success: boolean
  updateAvailable: boolean
  checkable: boolean
  currentVersion?: string
  latestVersion?: string
  error?: string
}

/** Release 元信息（GitHub API `latest` 返回滚动构建的资产更新时间） */
const RELEASE_API_LATEST = 'https://api.github.com/repos/yt-dlp/FFmpeg-Builds/releases/latest'

export type FfmpegInstallProgress = DownloadProgress

interface ResolvedFfmpeg {
  command: string
  source: 'downloaded' | 'path'
}

let installInFlight: Promise<FfmpegInstallResult> | null = null

/** 应用内下载的存放目录（与 yt-dlp 同级） */
function ffmpegDir(): string {
  return path.join(app.getPath('userData'), 'ffmpeg')
}

function executableName(): string {
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
}

function resolveFfmpeg(): ResolvedFfmpeg {
  const local = path.join(ffmpegDir(), executableName())
  if (fs.existsSync(local)) return { command: local, source: 'downloaded' }
  return { command: 'ffmpeg', source: 'path' }
}

/**
 * 传给 yt-dlp 的 `--ffmpeg-location`：应用内下载时指向所在目录
 * （共享库构建的 DLL 必须与 exe 同目录，因此返回目录而不是单文件路径）；
 * PATH 版无需传参，返回空串。
 */
export function getFfmpegLocation(): string {
  return fs.existsSync(path.join(ffmpegDir(), executableName())) ? ffmpegDir() : ''
}

/** 检查 ffmpeg 是否可用（含来源与自动安装能力） */
export async function checkFfmpegAvailable(): Promise<FfmpegCheckResult> {
  const asset = resolveFfmpegAsset(process.platform, process.arch)
  const resolved = resolveFfmpeg()
  try {
    const version = await runFfmpegVersion(resolved.command)
    return {
      available: true,
      version,
      source: resolved.source,
      installable: Boolean(asset),
      approxSizeMB: asset?.approxSizeMB
    }
  } catch (error) {
    return {
      available: false,
      error: error instanceof Error ? error.message : String(error),
      source: resolved.source,
      installable: Boolean(asset),
      approxSizeMB: asset?.approxSizeMB
    }
  }
}

/**
 * 检查 ffmpeg 是否有更新。
 * FFmpeg-Builds 是每日滚动构建、没有语义化版本：用本地版本号里的构建日期
 * 与 Release 资产的更新时间做比较。
 */
export async function checkFfmpegUpdate(): Promise<FfmpegUpdateResult> {
  const status = await checkFfmpegAvailable()
  if (!status.available) {
    return {
      success: false,
      updateAvailable: false,
      checkable: false,
      error: status.error || ffmpegError('ffmpeg.notInstalled')
    }
  }
  const current = String(status.version || '').trim()
  const localDate = ffmpegBuildDate(current)
  if (!localDate) {
    return {
      success: false,
      updateAvailable: false,
      checkable: false,
      currentVersion: current,
      error: ffmpegError('ffmpeg.noBuildDate')
    }
  }
  const asset = resolveFfmpegAsset(process.platform, process.arch)
  if (!asset) {
    return {
      success: false,
      updateAvailable: false,
      checkable: false,
      currentVersion: current,
      error: ffmpegError('ffmpeg.updateUnsupported')
    }
  }
  try {
    const raw = await fetchText(RELEASE_API_LATEST, 4 * 1024 * 1024)
    const data = JSON.parse(raw) as { assets?: Array<{ name?: string; updated_at?: string }> }
    const matched = data.assets?.find((item) => item.name === asset.fileName)
    const remoteDate = isoToDateStamp(String(matched?.updated_at || ''))
    if (!remoteDate) {
      return {
        success: false,
        updateAvailable: false,
        checkable: true,
        currentVersion: current,
        error: ffmpegError('ffmpeg.latestUnavailable')
      }
    }
    return {
      success: true,
      checkable: true,
      updateAvailable: remoteDate > localDate,
      currentVersion: current,
      latestVersion: formatDateStamp(remoteDate)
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

/** 下载并安装当前平台的 ffmpeg（校验官方 SHA-256 后解压到 userData） */
export function installFfmpeg(onProgress?: (progress: FfmpegInstallProgress) => void): Promise<FfmpegInstallResult> {
  if (installInFlight) return installInFlight
  installInFlight = performInstall(onProgress).finally(() => {
    installInFlight = null
  })
  return installInFlight
}

/**
 * 目录级移动：staging 与安装目标都在 userData 下，rename 通常就是原子的。
 * 万一仍报 EXDEV（userData 自身跨文件系统，比如目录挂载点 / 网络盘），退回「复制 + 删除」，
 * 保证安装不因为文件系统布局而失败；其它错误（权限、占用）原样抛出，交给回滚处理。
 */
function moveDirectory(from: string, to: string): void {
  try {
    fs.renameSync(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    logger.warn('跨文件系统移动目录，退回复制:', from, '->', to)
    fs.cpSync(from, to, { recursive: true })
    fs.rmSync(from, { recursive: true, force: true })
  }
}

async function performInstall(
  onProgress?: (progress: FfmpegInstallProgress) => void
): Promise<FfmpegInstallResult> {
  const asset = resolveFfmpegAsset(process.platform, process.arch)
  if (!asset) {
    return {
      success: false,
      error: ffmpegError('ffmpeg.platformUnsupported')
    }
  }

  const tempRoot = path.join(app.getPath('temp'), `aria2-ffmpeg-${Date.now()}`)
  const archivePath = path.join(tempRoot, asset.fileName)
  const extractDir = path.join(tempRoot, 'extract')
  // staging 与安装目标（userData/ffmpeg）同在 userData 下，见 moveDirectory
  const staging = path.join(app.getPath('userData'), `ffmpeg.staging-${Date.now()}`)

  try {
    fs.mkdirSync(extractDir, { recursive: true })

    // 先取官方校验和：拿不到就停止，绝不安装未校验的可执行文件
    const sums = await fetchText(`${RELEASE_BASE}/checksums.sha256`)
    const expected = findSha256ForFile(sums, asset.fileName)
    if (!expected) {
      return { success: false, error: ffmpegError('ffmpeg.checksumMissing') }
    }

    await downloadToFile(`${RELEASE_BASE}/${asset.fileName}`, archivePath, onProgress)

    const actual = await computeFileSha256(archivePath)
    if (actual !== expected) {
      logger.warn(`ffmpeg 校验失败：期望 ${expected.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…`)
      return {
        success: false,
        error: ffmpegError('ffmpeg.checksumMismatch', { expected: expected.slice(0, 12), actual: actual.slice(0, 12) })
      }
    }

    await extractFfmpegArchive(archivePath, extractDir)

    // 归档内是 `<build>/bin/ffmpeg(.exe)`（共享库构建还带 DLL），整个 bin 目录一起搬
    const ffmpegPath = findFfmpegBinary(extractDir)
    if (!ffmpegPath) {
      return { success: false, error: ffmpegError('ffmpeg.binaryMissing') }
    }
    const binDir = path.dirname(ffmpegPath)
    // 归档内的 bin 目录先复制到 userData 下的 staging：它与安装目标在同一文件系统，
    // 随后的移动才能原子完成（系统临时目录可能是 tmpfs，从那里 rename 过来必然 EXDEV）
    fs.cpSync(binDir, staging, { recursive: true })

    // 先把当前可用的旧安装挪到备份位（而非直接删除）：挪到新位置失败
    // （文件被占用等）或新装自检失败时，把备份挪回来——旧版继续可用，
    // 不会出现"旧的删了、新的没装上"的两头空。
    const target = ffmpegDir()
    const backup = target + '.backup'
    let hadBackup = false
    if (fs.existsSync(target)) {
      fs.rmSync(backup, { recursive: true, force: true })
      fs.renameSync(target, backup)
      hadBackup = true
    }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      moveDirectory(staging, target)
      if (process.platform !== 'win32') {
        fs.chmodSync(path.join(target, executableName()), 0o755)
        // ffprobe 也常被 yt-dlp 调用，缺失时一并修正权限
        const probe = path.join(target, 'ffprobe')
        if (fs.existsSync(probe)) fs.chmodSync(probe, 0o755)
      }

      // 真正执行一次，确认不是"解压成功但跑不起来"
      const version = await runFfmpegVersion(path.join(target, executableName()))
      logger.info(`ffmpeg 安装完成: ${version}`)
      // 安装成功后备份才允许删除；删不掉（Windows 上旧版 ffmpeg.exe 仍被进程占用，EBUSY/EPERM）
      // 只记日志并保留备份：新版本已经装好并自检通过，不能因为清理失败而回滚。
      // 留下的备份会在下次安装前再清一次
      if (hadBackup) {
        try {
          fs.rmSync(backup, { recursive: true, force: true })
        } catch (backupError) {
          logger.warn('ffmpeg 旧版本备份删除失败，暂时保留:', backupError)
        }
      }
      return { success: true, version }
    } catch (installError) {
      // 回滚：新装有问题时恢复旧版（若此前没有旧版则清理半成品）
      try {
        if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true })
        if (hadBackup) moveDirectory(backup, target)
      } catch (rollbackError) {
        logger.warn('ffmpeg 回滚失败:', rollbackError)
      }
      throw installError
    }
  } catch (error) {
    // 内层 catch 已负责回滚；这里不能再删 ffmpegDir()，否则会把刚恢复的旧版一并删掉
    logger.warn('ffmpeg 安装失败:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
    // 兜底：复制回退中途失败时别把 staging 留在 userData 里（rename 成功后这里本来就不存在）
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

/** 执行一次 `ffmpeg -version` 并返回首行（同时兼作可执行性自检） */
function runFfmpegVersion(command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, ['-version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      reject(new Error(ffmpegError('ffmpeg.timeout')))
    }, 10000)
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (chunk) => { stdout += chunk.toString() })
    proc.stderr?.on('data', (chunk) => { stderr += chunk.toString() })
    proc.on('error', (error) => {
      clearTimeout(timer)
      if (error.message.includes('ENOENT')) {
        reject(new Error(ffmpegError('ffmpeg.notDetected')))
      } else {
        reject(error)
      }
    })
    proc.on('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) {
        const firstLine = stdout.split(/\r?\n/)[0]?.trim() || 'ffmpeg'
        // 首行形如 "ffmpeg version N-128251-g6d1bfd7609-20261031 Copyright (c) ..."：
        // 只取版本号本身，避免版权声明这类长文本进入界面
        const match = /^ffmpeg version\s+([^\s]+)/i.exec(firstLine)
        resolve(match?.[1] ?? firstLine)
      } else {
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`))
      }
    })
  })
}

/**
 * 用系统 tar 解压到指定目录。
 *
 * 实现放在 archiveService：那条链路上已经踩过"PATH 里的 GNU tar 把带盘符路径当成
 * 远程主机"的坑（Git for Windows / MSYS2 会提供 tar.exe），两处必须共用同一份取舍，
 * 否则自动解压修好了、组件安装照样挂。
 */
async function extractFfmpegArchive(archivePath: string, destDir: string): Promise<void> {
  const result = await extractArchiveTo(archivePath, destDir)
  if (result.success) return
  if (result.reason === 'tar_not_available') throw new Error(ffmpegError('ffmpeg.tarUnavailable'))
  if (result.reason === 'extract_timeout') throw new Error(ffmpegError('ffmpeg.extractTimeout'))
  throw new Error(ffmpegError('ffmpeg.extractFailed', { detail: result.reason || ffmpegError('ffmpeg.unknownReason') }))
}

/** 深度优先查找 ffmpeg 可执行文件（归档内的目录层级来自官方构建，保持宽松） */
function findFfmpegBinary(dir: string): string | null {
  const names = ['ffmpeg.exe', 'ffmpeg']
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (entry.isFile() && names.includes(entry.name)) return path.join(dir, entry.name)
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findFfmpegBinary(path.join(dir, entry.name))
      if (found) return found
    }
  }
  return null
}
