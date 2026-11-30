/**
 * 流媒体（yt-dlp）下载的接口侧封装。
 *
 * yt-dlp 下载**不进 aria2 队列**，所以任务列表与动作要单独走 streamDownloadService；
 * 扩展侧按 source 字段区分动作该发给谁。remove 的语义与 aria2 对齐：
 * 只从列表移除 + 终止进程/清理临时目录，**不删除**已下载完成的文件
 * （扩展里是一键操作、没有确认框，顺手删用户已下完的文件等于无提示的数据丢失）。
 */
import { app } from 'electron'
import type http from 'node:http'
import type { ScopedLogger } from '../../utils/logger'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { resolveBaseDownloadDir } from '../../../src/shared/fileCategories'
import { checkYtdlpAvailable } from '../ytdlpService'
import {
  discardStreamDownload,
  forgetStreamTask,
  pauseStreamDownload,
  resumeStreamDownload,
  startStreamDownload,
  type StreamDownloadEvent
} from '../streamDownloadService'

/** 启动流媒体下载需要的能力 */
export interface StreamStartHost {
  logger: ScopedLogger
  send(res: http.ServerResponse, status: number, payload: unknown): void
  deps: {
    sendStreamEvent: (event: StreamDownloadEvent) => void
  }
}

/**
 * POST /api/stream：把**整页链接**交给 App 的 yt-dlp 下载模式。
 * 用于 B 站这类音视频分离、直链带签名校验的站点（扩展自己拿不到可用的媒体地址）。
 * 需要 App 已安装 yt-dlp 与 ffmpeg，错误码由扩展负责翻译成人话。
 */
export async function startStreamForUrl(
  host: StreamStartHost,
  res: http.ServerResponse,
  url: string,
  rawTitle: unknown
): Promise<void> {
  const ytdlp = await checkYtdlpAvailable()
  if (!ytdlp.available) {
    host.send(res, 200, { ok: false, code: 'ytdlp_missing', error: 'yt-dlp is not installed in the app' })
    return
  }

  const settings = getSettingsFresh()
  // 与普通下载一致：优先用户配置目录，未配置时落到系统下载目录
  const outputDir = resolveBaseDownloadDir(settings ?? undefined) || app.getPath('downloads')
  const started = await startStreamDownload(
    {
      url,
      title: typeof rawTitle === 'string' ? rawTitle.slice(0, 200) : undefined,
      outputDir
    },
    (event) => host.deps.sendStreamEvent(event)
  )
  host.send(res, 200, started.success
    ? { ok: true, id: started.id }
    : { ok: false, code: started.code ?? 'failed', error: started.error ?? 'Failed' })
}

/**
 * POST /api/stream-task：对流媒体任务执行动作。返回体与扩展侧的错误码约定保持一致。
 *
 * 进程已经结束的任务（完成/失败）没有可暂停的进程：pause/resume 直接判失败，
 * 让扩展把提示落到用户面前，而不是假装成功。
 */
export async function applyStreamTaskAction(
  action: 'pause' | 'resume' | 'remove',
  id: string
): Promise<{ ok: boolean; code?: string; error?: string }> {
  if (action === 'pause') {
    return pauseStreamDownload(id)
      ? { ok: true }
      : { ok: false, code: 'not_running', error: 'Task is not running' }
  }
  if (action === 'resume') {
    // resume 现在是异步的（重新拉起前要读一次全局限速，见 streamDownloadService）
    return (await resumeStreamDownload(id))
      ? { ok: true }
      : { ok: false, code: 'not_paused', error: 'Task is not paused' }
  }

  // remove 只做"从列表移除"：终止进程、清临时目录，**不动已下载完成的文件**。
  await discardStreamDownload(id)
  forgetStreamTask(id)
  return { ok: true }
}
