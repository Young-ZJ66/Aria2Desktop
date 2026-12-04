import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const h = vi.hoisted(() => ({
  state: {
    userData: '',
    temp: '',
    behavior: { code: 0, stdout: '', stderr: '', errorCode: '', rawError: undefined as unknown },
    mkdirRawError: undefined as unknown,
    renameStagingRawError: undefined as unknown,
    /** 从系统临时目录发起的 rename 一律失败（模拟 /tmp 是 tmpfs、与 userData 不在同一文件系统） */
    renameTempRawError: undefined as unknown,
    /** 删除备份目录失败（模拟 Windows 上旧版可执行文件仍被进程占用） */
    removeBackupRawError: undefined as unknown
  },
  fetchText: vi.fn(),
  downloadToFile: vi.fn(),
  computeFileSha256: vi.fn(),
  extractArchiveTo: vi.fn(),
  asset: { fileName: 'ffmpeg-test.zip', approxSizeMB: 80 }
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? h.state.userData : h.state.temp) }
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => 'zh' }))
vi.mock('../utils/mainErrorCopy', () => ({
  mainError: (_locale: string, key: string, params?: Record<string, unknown>) =>
    params ? key + ':' + JSON.stringify(params) : key
}))
vi.mock('../utils/ffmpegAssets', () => ({
  resolveFfmpegAsset: (platform: string) => (platform === 'darwin' ? null : h.asset)
}))
vi.mock('../utils/downloader', () => ({
  fetchText: h.fetchText,
  downloadToFile: h.downloadToFile
}))
vi.mock('../utils/fileHash', () => ({ computeFileSha256: h.computeFileSha256 }))
vi.mock('./archiveService', () => ({ extractArchiveTo: h.extractArchiveTo }))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const patched = {
    ...actual,
    mkdirSync: (target: fs.PathLike, options?: unknown) => {
      if (h.state.mkdirRawError !== undefined) throw h.state.mkdirRawError
      return (actual.mkdirSync as (...args: unknown[]) => unknown)(target, options)
    },
    renameSync: (from: fs.PathLike, to: fs.PathLike) => {
      if (h.state.renameTempRawError !== undefined && String(from).startsWith(h.state.temp)) {
        throw h.state.renameTempRawError
      }
      if (h.state.renameStagingRawError !== undefined && String(from).includes('ffmpeg.staging')) {
        throw h.state.renameStagingRawError
      }
      return actual.renameSync(from, to)
    },
    rmSync: (target: fs.PathLike, options?: unknown) => {
      // 只在备份已经存在时才失败：安装前清理旧备份的那次 rmSync 不受影响
      if (h.state.removeBackupRawError !== undefined && String(target).endsWith('.backup') && actual.existsSync(target)) {
        throw h.state.removeBackupRawError
      }
      return (actual.rmSync as (...args: unknown[]) => unknown)(target, options)
    }
  }
  return { ...patched, default: patched }
})
vi.mock('child_process', async () => {
  const { EventEmitter } = await import('node:events')
  type Emitter = InstanceType<typeof EventEmitter>
  return {
    spawn: (_command: string, _args: string[]) => {
      const child = new EventEmitter() as Emitter & {
        stdout: Emitter
        stderr: Emitter
        kill: () => void
      }
      child.stdout = new EventEmitter()
      child.stderr = new EventEmitter()
      child.kill = vi.fn()
      const behavior = h.state.behavior
      setImmediate(() => {
        if (behavior.rawError !== undefined) {
          child.emit('error', behavior.rawError)
          return
        }
        if (behavior.errorCode) {
          child.emit('error', Object.assign(new Error(behavior.errorCode), { code: behavior.errorCode }))
          return
        }
        if (behavior.stdout) child.stdout.emit('data', Buffer.from(behavior.stdout))
        if (behavior.stderr) child.stderr.emit('data', Buffer.from(behavior.stderr))
        child.emit('exit', behavior.code)
      })
      return child
    }
  }
})

const { checkFfmpegAvailable, checkFfmpegUpdate, installFfmpeg } = await import('./ffmpegService')

const ASSET_NAME = h.asset.fileName
const HASH = 'a'.repeat(64)
const EXECUTABLE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'

function installedDir(): string {
  return path.join(h.state.userData, 'ffmpeg')
}

function installedBinary(): string {
  return path.join(installedDir(), EXECUTABLE)
}

function versionOutput(buildDate: string): string {
  return 'ffmpeg version N-128251-g6d1bfd7609-' + buildDate + ' Copyright (c) 2000-2026 the FFmpeg developers\n'
}

/** 解压桩：构造 <build>/bin/ffmpeg，并可额外放一个无二进制的目录，触发递归遍历的 false 分支 */
function stubExtract(options: { probe?: boolean; emptyDir?: boolean } = {}): void {
  h.extractArchiveTo.mockImplementation(async (_archive: string, dest: string) => {
    if (options.emptyDir) {
      const empty = path.join(dest, 'aaa-empty')
      fs.mkdirSync(empty, { recursive: true })
      fs.writeFileSync(path.join(empty, 'readme.txt'), 'no binary here')
    }
    const bin = path.join(dest, 'build', 'bin')
    fs.mkdirSync(bin, { recursive: true })
    fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), 'binary')
    if (options.probe) fs.writeFileSync(path.join(bin, 'ffprobe'), 'probe')
    return { success: true }
  })
}

beforeEach(() => {
  h.state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-ffc3-user-'))
  h.state.temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-ffc3-tmp-'))
  h.state.behavior = { code: 0, stdout: versionOutput('20261001'), stderr: '', errorCode: '', rawError: undefined }
  h.state.mkdirRawError = undefined
  h.state.renameStagingRawError = undefined
  h.state.renameTempRawError = undefined
  h.state.removeBackupRawError = undefined
  h.fetchText.mockReset()
  h.downloadToFile.mockReset()
  h.computeFileSha256.mockReset()
  h.extractArchiveTo.mockReset()
  h.fetchText.mockResolvedValue(HASH + '  ' + ASSET_NAME)
  h.downloadToFile.mockResolvedValue(undefined)
  h.computeFileSha256.mockResolvedValue(HASH)
  stubExtract()
})

afterEach(() => {
  fs.rmSync(h.state.userData, { recursive: true, force: true })
  fs.rmSync(h.state.temp, { recursive: true, force: true })
})

describe('ffmpeg 版本解析与检查异常分类补测', () => {
  it('stdout 为空时版本回退为 ffmpeg，非版本格式时保留首行', async () => {
    h.state.behavior.stdout = ''
    const empty = await checkFfmpegAvailable()
    expect(empty.available).toBe(true)
    expect(empty.version).toBe('ffmpeg')

    h.state.behavior.stdout = 'custom ffmpeg build\n'
    const custom = await checkFfmpegAvailable()
    expect(custom.available).toBe(true)
    expect(custom.version).toBe('custom ffmpeg build')
  })

  it('错误消息为空时检查更新回退到未安装文案', async () => {
    h.state.behavior.rawError = new Error('')
    const result = await checkFfmpegUpdate()
    expect(result.success).toBe(false)
    expect(result.checkable).toBe(false)
    expect(result.error).toContain('ffmpeg.notInstalled')
  })

  it('更新检查遇到非 Error 异常时把字符串转成错误文本', async () => {
    fs.mkdirSync(installedDir(), { recursive: true })
    fs.writeFileSync(installedBinary(), 'binary')
    h.fetchText.mockRejectedValue('network-down')
    const result = await checkFfmpegUpdate()
    expect(result.success).toBe(false)
    expect(result.checkable).toBe(true)
    expect(result.error).toBe('network-down')
  })
})

describe('ffmpeg 安装收尾与回滚补测', () => {
  it('非 Windows 且归档内没有 ffprobe 时只修正主程序权限，并跳过无二进制的目录', async () => {
    stubExtract({ probe: false, emptyDir: true })
    const original = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      const result = await installFfmpeg()
      expect(result.success).toBe(true)
      expect(fs.existsSync(path.join(installedDir(), 'ffmpeg'))).toBe(true)
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true })
    }
  })

  it('自检以非零码退出且没有 stderr 时回退为退出码文案', async () => {
    h.state.behavior = { code: 3, stdout: '', stderr: '', errorCode: '', rawError: undefined }
    const result = await installFfmpeg()
    expect(result.success).toBe(false)
    expect(result.error).toBe('ffmpeg exited with code 3')
  })

  it('替换阶段抛非 Error 时清理半成品并保留原始字符串原因', async () => {
    fs.mkdirSync(installedDir(), { recursive: true })
    fs.writeFileSync(installedBinary(), 'old-binary')
    h.state.renameStagingRawError = 'rename-raw-failure'
    const result = await installFfmpeg()
    expect(result.success).toBe(false)
    expect(result.error).toBe('rename-raw-failure')
    expect(fs.readFileSync(installedBinary(), 'utf8')).toBe('old-binary')
  })

  it('创建解压目录抛非 Error 时外层兜底返回字符串原因', async () => {
    h.state.mkdirRawError = 'mkdir-raw-failure'
    const result = await installFfmpeg()
    expect(result.success).toBe(false)
    expect(result.error).toBe('mkdir-raw-failure')
  })
})

describe('ffmpeg staging 位置与备份清理', () => {
  function stagingLeftovers(): string[] {
    return fs.readdirSync(h.state.userData).filter((name) => name.startsWith('ffmpeg.staging-'))
  }

  function exdevError(): NodeJS.ErrnoException {
    return Object.assign(new Error('Invalid cross-device link'), { code: 'EXDEV' })
  }

  it('staging 放在 userData 下：系统临时目录跨文件系统（rename 报 EXDEV）也能装好', async () => {
    // Linux 的 /tmp 常是 tmpfs：从那里 rename 到 userData 必然 EXDEV
    h.state.renameTempRawError = exdevError()

    const result = await installFfmpeg()

    expect(result.success).toBe(true)
    expect(result.version).toEqual(expect.any(String))
    expect(fs.readFileSync(installedBinary(), 'utf8')).toBe('binary')
    expect(stagingLeftovers()).toEqual([])
  })

  it('userData 自身跨文件系统时退回复制并删除源目录', async () => {
    h.state.renameTempRawError = exdevError()
    h.state.renameStagingRawError = exdevError()

    const result = await installFfmpeg()

    expect(result.success).toBe(true)
    expect(fs.readFileSync(installedBinary(), 'utf8')).toBe('binary')
    expect(stagingLeftovers()).toEqual([])
  })

  it('备份删不掉时不回滚已经装好并自检通过的新版本', async () => {
    fs.mkdirSync(installedDir(), { recursive: true })
    fs.writeFileSync(installedBinary(), 'old-binary')
    // Windows：旧版 ffmpeg.exe 还被某个进程运行着，删除备份报 EBUSY
    h.state.removeBackupRawError = Object.assign(new Error('busy'), { code: 'EBUSY' })

    const result = await installFfmpeg()

    expect(result.success).toBe(true)
    expect(fs.readFileSync(installedBinary(), 'utf8')).toBe('binary')
    expect(fs.existsSync(installedDir() + '.backup')).toBe(true)
  })

  it('自检失败时从备份恢复旧版本（staging 改到 userData 后回滚路径仍可用）', async () => {
    fs.mkdirSync(installedDir(), { recursive: true })
    fs.writeFileSync(installedBinary(), 'old-binary')
    h.state.behavior = { code: 1, stdout: '', stderr: 'broken', errorCode: '', rawError: undefined }

    const result = await installFfmpeg()

    expect(result.success).toBe(false)
    expect(result.error).toContain('broken')
    expect(fs.readFileSync(installedBinary(), 'utf8')).toBe('old-binary')
    expect(fs.existsSync(installedDir() + '.backup')).toBe(false)
    expect(stagingLeftovers()).toEqual([])
  })
})
