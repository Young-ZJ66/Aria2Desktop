import { app } from 'electron'
import * as path from 'path'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import {
  checkYtdlpAvailable,
  checkYtdlpUpdate,
  getFormatUrl,
  getPlaylistInfo,
  getVideoInfo,
  installYtdlp
} from '../../services/ytdlpService'
import {
  checkFfmpegAvailable,
  checkFfmpegUpdate,
  installFfmpeg
} from '../../services/ffmpegService'
import {
  cancelStreamDownload,
  deleteStreamDownloadFile,
  discardStreamDownload,
  pauseStreamDownload,
  resumeStreamDownload,
  startStreamDownload,
  type StreamDownloadRequest
} from '../../services/streamDownloadService'
import {
  isInsideDownloadRoot,
  resolveBaseDownloadDir,
  logger,
  type IpcHandlerContext
} from './shared'

/**
 * yt-dlp / ffmpeg 流媒体能力（按需下载）。
 *
 * 通道分三类：能力探测/安装（ytdlp-*、ffmpeg-*）、流媒体下载（stream-download-*，
 * 进度与终态都走独立事件通道而不是 invoke 返回值）、元信息解析（ytdlp-video-info 等）。
 */
export function registerYtdlpHandlers(ctx: IpcHandlerContext): void {
  ctx.handle('ytdlp-check', async () => await checkYtdlpAvailable(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { available: false, installable: false, error: 'Unauthorized' }
  })

  // 下载/校验/替换都在主进程完成；进度经独立事件推给渲染层（invoke 本身只返回最终结果）
  ctx.handle('ytdlp-install', async (event) => {
    return await installYtdlp((progress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('ytdlp-install-progress', progress)
      }
    })
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, error: 'Unauthorized' }
  })

  ctx.handle('ytdlp-check-update', async () => await checkYtdlpUpdate(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, updateAvailable: false, checkable: false, error: 'Unauthorized' }
  })

  ctx.handle('ffmpeg-check', async () => await checkFfmpegAvailable(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { available: false, installable: false, error: 'Unauthorized' }
  })

  ctx.handle('ffmpeg-check-update', async () => await checkFfmpegUpdate(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, updateAvailable: false, checkable: false, error: 'Unauthorized' }
  })

  ctx.handle('ffmpeg-install', async (event) => {
    return await installFfmpeg((progress) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send('ffmpeg-install-progress', progress)
      }
    })
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, error: 'Unauthorized' }
  })

  // yt-dlp 下载模式（需要合并音轨时使用）：进度/完成/失败/取消走事件通道
  ctx.handle('stream-download-start', async (event, request: unknown) => {
    const input = request as Partial<StreamDownloadRequest> | null
    if (
      !input
      || typeof input.url !== 'string'
      || (input.formatId !== undefined && typeof input.formatId !== 'string')
      || (input.merge !== undefined && typeof input.merge !== 'boolean')
      || (input.title !== undefined && typeof input.title !== 'string')
      || typeof input.outputDir !== 'string'
      || (input.cookieFile !== undefined && typeof input.cookieFile !== 'string')
      || (input.extractAudio !== undefined && typeof input.extractAudio !== 'boolean')
    ) {
      return { success: false, code: 'invalid_request', error: 'Invalid request' }
    }
    // D-19：流媒体保存目录必须落在用户配置的下载根目录内。
    // 这里不能只信渲染层传参：yt-dlp 会按该路径 mkdir -p 并写入最终文件，
    // 不校验等于把“向任意绝对路径写文件”的能力交给了渲染层。
    const outputDir = input.outputDir.trim()
    const baseDir = resolveBaseDownloadDir(getSettingsFresh() ?? undefined) || app.getPath('downloads')
    if (!outputDir || !path.isAbsolute(outputDir) || !(await isInsideDownloadRoot(outputDir, baseDir))) {
      logger.warn('[IpcController] 拦截 stream-download-start：保存目录不在下载目录内')
      return { success: false, code: 'path_not_allowed', error: 'Output directory outside download root' }
    }
    // playlist/subtitle 是嵌套结构，这里只查顶层形状（对象/数组），逐项校验在服务内完成：
    // 校验规则（id/语言/数量上限等）只存在于服务一处，避免 handler 与服务双份漂移
    if (
      (input.playlist !== undefined
        && (typeof input.playlist !== 'object' || !Array.isArray(input.playlist.ids)))
      || (input.subtitle !== undefined
        && (typeof input.subtitle !== 'object'
          || typeof input.subtitle.enabled !== 'boolean'
          || !Array.isArray(input.subtitle.languages)))
    ) {
      return { success: false, code: 'invalid_request', error: 'Invalid request' }
    }
    return await startStreamDownload(
      {
        url: input.url,
        formatId: input.formatId,
        merge: input.merge,
        title: input.title,
        outputDir,
        playlist: input.playlist,
        subtitle: input.subtitle,
        cookieFile: input.cookieFile,
        extractAudio: input.extractAudio
      },
      (streamEvent) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('stream-download-event', streamEvent)
        }
      }
    )
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, code: 'invalid_request', error: 'Unauthorized' }
  })

  ctx.handle('stream-download-cancel', (event, id: unknown) => {
    if (typeof id !== 'string' || !id) return false
    return cancelStreamDownload(id)
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: false
  })

  ctx.handle('stream-download-discard', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return false
    return discardStreamDownload(id)
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: false
  })

  ctx.handle('stream-download-pause', (_event, id: unknown) => {
    if (typeof id !== 'string' || !id) return false
    return pauseStreamDownload(id)
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: false
  })

  // 显式写出返回类型：异步 handler 会让 TS 把 R 推断成 Promise<boolean>，
  // 而 failureValue: false 需要 R = boolean 才对得上（见 registerSecureHandler 的 Awaited<R>）
  ctx.handle<[unknown], Promise<boolean>>('stream-download-resume', async (_event, id) => {
    if (typeof id !== 'string' || !id) return false
    // resume 现在是异步的（重新拉起前要读一次全局限速）
    return await resumeStreamDownload(id)
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: false
  })

  ctx.handle('stream-download-delete-file', async (_event, filePath: unknown, outputDir: unknown) => {
    if (typeof filePath !== 'string' || !filePath || typeof outputDir !== 'string' || !outputDir) {
      return { success: false, error: 'Invalid request' }
    }
    return await deleteStreamDownloadFile(filePath, outputDir)
  }, {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, error: 'Unauthorized' }
  })

  ctx.handle('ytdlp-video-info', async (event, url: string) => await getVideoInfo(url), {
    getMainWindow: ctx.getMainWindow
  })

  ctx.handle('ytdlp-format-url', async (event, url: string, formatId: string) =>
    await getFormatUrl(url, formatId), { getMainWindow: ctx.getMainWindow })

  // 播放列表解析（flat 模式）：URL 合法性在服务内校验（与 ytdlp-video-info 同口径）
  ctx.handle('ytdlp-playlist-info', async (event, url: string) =>
    await getPlaylistInfo(url), { getMainWindow: ctx.getMainWindow })
}
