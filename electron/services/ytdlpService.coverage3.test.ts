import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

/**
 * ytdlpService 分支补测：可执行文件回退、非 Error 异常、安装失败清理、
 * 视频/格式字段缺省与 stderr 空回退。所有 spawn/fs/网络均桩掉。
 */

type Behavior = {
  stdout?: string[]
  stderr?: string[]
  exitCode?: number
  error?: unknown
  hang?: boolean
}

const h = vi.hoisted(() => {
  const state = {
    packaged: false,
    asset: { fileName: 'yt-dlp.exe', executable: 'yt-dlp.exe', approxSizeMB: 24 } as
      | { fileName: string; executable: string; approxSizeMB: number }
      | null,
    userData: 'C:/Users/test/AppData',
    exists: new Set<string>(),
    mkdirs: [] as string[],
    removed: [] as string[],
    renames: [] as Array<[string, string]>,
    chmods: [] as Array<[string, number]>,
    spawnCalls: [] as Array<{ command: string; args: string[]; options: unknown }>,
    behaviors: [] as Behavior[],
    fetchTextResult: '' as string | (() => string),
    downloadCalls: [] as Array<{ url: string; destPath: string }>,
    downloadThrows: null as unknown,
    expectedSha: 'a'.repeat(64) as string | null,
    actualSha: 'a'.repeat(64),
    logs: { info: [] as unknown[][], warn: [] as unknown[][] }
  }
  return { state }
})

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => h.state.userData, getName: () => 'test' }
}))
vi.mock('../utils/appEnv', () => ({
  get isPackagedApp() { return h.state.packaged },
  get isDevMode() { return false }
}))
vi.mock('../utils/ytdlpAssets', () => ({
  resolveYtdlpAsset: () => h.state.asset
}))
vi.mock('../utils/sha256Sums', () => ({
  findSha256ForFile: () => h.state.expectedSha
}))
vi.mock('../utils/fileHash', () => ({
  computeFileSha256: async () => h.state.actualSha
}))
vi.mock('../utils/downloader', () => ({
  downloadToFile: async (url: string, destPath: string) => {
    h.state.downloadCalls.push({ url, destPath })
    if (h.state.downloadThrows) throw h.state.downloadThrows
  },
  fetchText: async () => {
    const value = h.state.fetchTextResult
    return typeof value === 'function' ? value() : value
  }
}))
vi.mock('../utils/mainErrorCopy', () => ({
  mainError: (_locale: string, key: string, params?: Record<string, string | number>) =>
    params ? `${key}:${JSON.stringify(params)}` : key
}))
vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => 'zh' }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn((...args: unknown[]) => h.state.logs.info.push(args)),
    warn: vi.fn((...args: unknown[]) => h.state.logs.warn.push(args)),
    error: vi.fn()
  })
}))
vi.mock('../utils/ipcInputValidation', () => ({
  isSafeHttpUrl: (raw: unknown) =>
    typeof raw === 'string' && /^https?:\/\/[^\s]+$/.test(raw)
}))

vi.mock('child_process', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    spawn: (command: string, args: string[], options: unknown) => {
      h.state.spawnCalls.push({ command, args, options })
      const behavior = (h.state.behaviors.shift() ?? {}) as Behavior
      const child = new EventEmitter() as unknown as {
        stdout: InstanceType<typeof EventEmitter>
        stderr: InstanceType<typeof EventEmitter>
        emit: (event: string, ...args: unknown[]) => boolean
        kill: (signal: string) => void
        pid: number
      }
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.pid = 2000 + h.state.spawnCalls.length
      child.kill = () => {}
      if (!behavior.hang) {
        queueMicrotask(() => {
          if (behavior.error) {
            child.emit('error', behavior.error)
            return
          }
          for (const chunk of behavior.stdout ?? []) child.stdout.emit('data', Buffer.from(chunk))
          for (const chunk of behavior.stderr ?? []) child.stderr.emit('data', Buffer.from(chunk))
          child.emit('exit', behavior.exitCode ?? 0)
        })
      }
      return child
    }
  }
})

const fsMock = {
  existsSync: (p: string) => h.state.exists.has(fsKey(p)),
  mkdirSync: (p: string) => h.state.mkdirs.push(fsKey(p)),
  rmSync: (p: string) => {
    h.state.removed.push(fsKey(p))
    h.state.exists.delete(fsKey(p))
  },
  renameSync: (from: string, to: string) => {
    h.state.renames.push([fsKey(from), fsKey(to)])
    h.state.exists.delete(fsKey(from))
    h.state.exists.add(fsKey(to))
  },
  chmodSync: (p: string, mode: number) => h.state.chmods.push([fsKey(p), mode])
}
vi.mock('fs', () => ({ ...fsMock, default: fsMock }))

const service = await import('./ytdlpService')

function fsKey(p: string): string {
  return p.replace(/\\/g, '/')
}

function reset(): void {
  const s = h.state
  s.packaged = false
  s.asset = { fileName: 'yt-dlp.exe', executable: 'yt-dlp.exe', approxSizeMB: 24 }
  s.exists.clear()
  s.mkdirs.length = 0
  s.removed.length = 0
  s.renames.length = 0
  s.chmods.length = 0
  s.spawnCalls.length = 0
  s.behaviors.length = 0
  s.fetchTextResult = ''
  s.downloadCalls.length = 0
  s.downloadThrows = null
  s.expectedSha = 'a'.repeat(64)
  s.actualSha = 'a'.repeat(64)
  s.logs.info.length = 0
  s.logs.warn.length = 0
}

beforeEach(reset)
afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(process, 'platform', { value: process.platform, configurable: true })
})

describe('ytdlpService 分支补测：可执行文件与异常类型', () => {
  it('非 win32 且无下载资源时回退到无扩展名的 yt-dlp 命令', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    h.state.asset = null
    h.state.behaviors.push({ stdout: ['1.2.3'] })

    const result = await service.checkYtdlpAvailable()

    expect(result.available).toBe(true)
    expect(h.state.spawnCalls[0].command).toBe('yt-dlp')
  })

  it('打包态但随包目录没有可执行文件时回退到 PATH', async () => {
    h.state.packaged = true
    ;(process as unknown as { resourcesPath: string }).resourcesPath = 'C:/Program Files/Aria2Desktop/resources'
    h.state.behaviors.push({ stdout: ['1.2.3'] })

    const result = await service.checkYtdlpAvailable()

    expect(result.source).toBe('path')
    expect(h.state.spawnCalls[0].command).toBe('yt-dlp')
  })

  it('可用性探测抛出非 Error 时用 String 转换', async () => {
    h.state.behaviors.push({
      error: {
        message: 'plain-availability-failure',
        toString: () => 'plain-availability-failure'
      }
    })

    const result = await service.checkYtdlpAvailable()

    expect(result.available).toBe(false)
    expect(result.error).toBe('plain-availability-failure')
  })

  it('未安装且底层错误为空串时使用 notInstalled 文案', async () => {
    h.state.behaviors.push({ error: new Error('') })

    const result = await service.checkYtdlpUpdate()

    expect(result.success).toBe(false)
    expect(result.error).toBe('ytdlp.notInstalled')
    expect(h.state.fetchTextResult).toBe('')
  })

  it('本地版本为空时只要有官方 tag 就认为可更新', async () => {
    h.state.behaviors.push({ stdout: [''] })
    h.state.fetchTextResult = JSON.stringify({ tag_name: '2026.02.02' })

    const result = await service.checkYtdlpUpdate()

    expect(result.success).toBe(true)
    expect(result.updateAvailable).toBe(true)
    expect(result.currentVersion).toBe('')
    expect(result.latestVersion).toBe('2026.02.02')
  })

  it('更新检查的网络异常为非 Error 时转成字符串', async () => {
    h.state.behaviors.push({ stdout: ['2025.01.01'] })
    h.state.fetchTextResult = () => {
      throw 'plain-update-failure'
    }

    const result = await service.checkYtdlpUpdate()

    expect(result.success).toBe(false)
    expect(result.error).toBe('plain-update-failure')
  })

  it('安装失败但尚未替换目标文件时不删除目标', async () => {
    h.state.downloadThrows = new Error('download failed')

    const result = await service.installYtdlp()

    expect(result.success).toBe(false)
    expect(result.error).toBe('download failed')
    expect(h.state.removed).not.toContain('C:/Users/test/AppData/yt-dlp/yt-dlp.exe')
  })

  it('安装失败为非 Error 时转成字符串', async () => {
    h.state.downloadThrows = 'plain-install-failure'

    const result = await service.installYtdlp()

    expect(result).toEqual({ success: false, error: 'plain-install-failure' })
  })
})

describe('ytdlpService 分支补测：解析字段缺省', () => {
  it('格式字段缺失时逐项回退（formatId/ext/vcodec/acodec/note 空串，分辨率 audio only）', async () => {
    h.state.behaviors.push({
      stdout: [JSON.stringify({
        formats: [{ format_id: null, ext: null, fps: 0, filesize: 0, filesize_approx: 0, vcodec: null, acodec: null, format_note: null }]
      })]
    })

    const result = await service.getVideoInfo('https://example.com/v')

    expect(result.success).toBe(true)
    expect(result.info?.formats[0]).toEqual({
      formatId: '',
      ext: '',
      resolution: 'audio only',
      fps: null,
      filesize: null,
      vcodec: 'none',
      acodec: 'none',
      note: ''
    })
    expect(result.info?.title).toBe('Unknown')
    expect(result.info?.url).toBe('')
    expect(result.info?.ext).toBe('mp4')
    expect(result.info?.format).toBe('mp4 (best)')
  })

  it('视频解析抛出非 Error 时转成字符串', async () => {
    h.state.behaviors.push({
      error: { message: 'plain-video-error', toString: () => 'plain-video-error' }
    })

    const result = await service.getVideoInfo('https://example.com/v')

    expect(result.success).toBe(false)
    expect(result.error).toBe('plain-video-error')
  })

  it('直链响应缺字段时回退空 URL、Unknown 标题与 mp4 扩展名', async () => {
    h.state.behaviors.push({ stdout: [JSON.stringify({})] })

    const result = await service.getFormatUrl('https://example.com/v', '137')

    expect(result).toEqual({
      success: true,
      downloadUrl: '',
      title: 'Unknown',
      ext: 'mp4',
      httpHeaders: {}
    })
  })

  it('直链解析抛出非 Error 时转成字符串', async () => {
    h.state.behaviors.push({
      error: { message: 'plain-format-error', toString: () => 'plain-format-error' }
    })

    const result = await service.getFormatUrl('https://example.com/v', '137')

    expect(result.success).toBe(false)
    expect(result.error).toBe('plain-format-error')
  })

  it('播放列表解析抛出非 Error 时转成字符串', async () => {
    h.state.behaviors.push({
      error: { message: 'plain-playlist-error', toString: () => 'plain-playlist-error' }
    })

    const result = await service.getPlaylistInfo('https://example.com/list')

    expect(result.success).toBe(false)
    expect(result.error).toBe('plain-playlist-error')
  })

  it('子进程非零退出且没有 stderr 时使用退出码文案', async () => {
    h.state.behaviors.push({ exitCode: 3 })

    const result = await service.checkYtdlpAvailable()

    expect(result.available).toBe(false)
    expect(result.error).toBe('yt-dlp exited with code 3')
  })
})
