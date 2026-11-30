import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** archiveService 第二批补测：候选盘符回退、目标目录不存在、清理/创建非 Error 与超长条目列表。 */
const holder = vi.hoisted(() => ({
  plan: [] as Array<{ kind: 'exit', code: number, stdout?: string, stdoutChunks?: string[], stderr?: string } | { kind: 'error', code?: string }>,
  calls: [] as Array<{ args: string[] }>,
  readdirRawError: undefined as unknown,
  cleanupRawError: undefined as unknown,
  mkdirRawError: undefined as unknown
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const patched = {
    ...actual,
    default: actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (holder.readdirRawError !== undefined) throw holder.readdirRawError
      return actual.readdirSync(...args)
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (holder.cleanupRawError !== undefined) throw holder.cleanupRawError
      return actual.rmSync(...args)
    }
  }
  return { ...patched, promises: { ...actual.promises, mkdir: actual.promises.mkdir } }
})
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '' } }))
vi.mock('electron-log/main', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), transports: { file: {}, console: {} } }
}))
vi.mock('child_process', async () => {
  const { EventEmitter: Emitter } = await import('events')
  return {
    spawn: (command: string, args: string[]) => {
      holder.calls.push({ args })
      type EmitterInstance = InstanceType<typeof Emitter>
      const child = new Emitter() as EmitterInstance & { stdout: EmitterInstance, stderr: EmitterInstance, kill: () => void }
      child.stdout = new Emitter()
      child.stderr = new Emitter()
      child.kill = vi.fn()
      const item = holder.plan.shift()
      setImmediate(() => {
        if (!item) { child.emit('exit', 0); return }
        if (item.kind === 'error') { child.emit('error', Object.assign(new Error('spawn failed'), { code: item.code })); return }
        if (item.stdoutChunks) {
          for (const chunk of item.stdoutChunks) child.stdout.emit('data', Buffer.from(chunk))
        } else if (item.stdout) {
          child.stdout.emit('data', Buffer.from(item.stdout))
        }
        if (item.stderr) child.stderr.emit('data', Buffer.from(item.stderr))
        child.emit('exit', item.code)
      })
      return child
    }
  }
})

const { extractArchiveTo, resolveTarCommandForTest } = await import('./archiveService')

let tmpDir = ''
let archivePath = ''

beforeEach(() => {
  holder.plan = []
  holder.calls = []
  holder.readdirRawError = undefined
  holder.cleanupRawError = undefined
  holder.mkdirRawError = undefined
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cov3-'))
  archivePath = path.join(tmpDir, 'bundle.zip')
  fs.writeFileSync(archivePath, 'zip')
})
afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }) })

describe('archiveService 第二批分支补测', () => {
  it('SystemRoot 缺失时回退 windir，两者都缺失时仍构造 C/D 候选', () => {
    const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
    try {
      delete process.env.SystemRoot
      process.env.windir = 'D:\\Windows'
      const fromWindir = resolveTarCommandForTest('win32')
      expect(fromWindir).toEqual(expect.arrayContaining(['D:\\Windows\\System32\\tar.exe']))

      delete process.env.SystemRoot
      delete process.env.windir
      const fallback = resolveTarCommandForTest('win32')
      expect(fallback.length).toBeGreaterThanOrEqual(2)
    } finally {
      if (saved.SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved.SystemRoot
      if (saved.windir === undefined) delete process.env.windir; else process.env.windir = saved.windir
    }
  })

  it('运行时解析 tar 时同样回退 windir 与空环境变量', async () => {
    const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
    try {
      delete process.env.SystemRoot
      process.env.windir = 'D:\\Windows'
      holder.plan = [{ kind: 'exit', code: 0 }, { kind: 'exit', code: 0 }]
      await expect(extractArchiveTo(archivePath, tmpDir)).resolves.toMatchObject({ success: true })

      delete process.env.SystemRoot
      delete process.env.windir
      holder.plan = [{ kind: 'exit', code: 0 }, { kind: 'exit', code: 0 }]
      await expect(extractArchiveTo(archivePath, tmpDir)).resolves.toMatchObject({ success: true })
    } finally {
      if (saved.SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved.SystemRoot
      if (saved.windir === undefined) delete process.env.windir; else process.env.windir = saved.windir
    }
  })

  it('目标目录尚不存在时不列举条目，创建后照常解压', async () => {
    const target = path.join(tmpDir, 'not-created-yet')
    holder.plan = [{ kind: 'exit', code: 0 }]
    const result = await extractArchiveTo(archivePath, target)
    expect(result).toEqual({ success: true, extracted: true, targetDir: target, skipped: 0 })
    expect(holder.calls).toHaveLength(1)
    expect(fs.existsSync(target)).toBe(true)
  })

  it('清理阶段抛出非 Error 时只记录日志，仍返回 tar 的失败原因', async () => {
    holder.readdirRawError = 'cleanup-raw-failure'
    holder.plan = [{ kind: 'exit', code: 0, stdout: 'bundle/' }, { kind: 'exit', code: 2, stderr: 'tar: broken' }]
    const result = await extractArchiveTo(archivePath, tmpDir)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('tar: broken')
  })

  it('创建目标目录抛出非 Error 时把字符串转成失败原因', async () => {
    const target = path.join(tmpDir, 'mkdir-fails')
    const actualPromises = fs.promises
    const originalMkdir = actualPromises.mkdir
    holder.mkdirRawError = 'mkdir-raw-failure'
    vi.spyOn(actualPromises, 'mkdir').mockImplementation((async (...args: unknown[]) => {
      if (holder.mkdirRawError !== undefined) throw holder.mkdirRawError
      return originalMkdir.apply(actualPromises, args as never)
    }) as typeof actualPromises.mkdir)
    try {
      holder.plan = [{ kind: 'exit', code: 0 }]
      const result = await extractArchiveTo(archivePath, target)
      expect(result.success).toBe(false)
      expect(result.reason).toBe('mkdir-raw-failure')
    } finally {
      vi.restoreAllMocks()
      holder.mkdirRawError = undefined
    }
  })

  it('解压 tar 非零退出且没有 stderr 时回退退出码文案', async () => {
    holder.plan = [{ kind: 'exit', code: 0, stdout: '' }, { kind: 'exit', code: 2 }]
    const result = await extractArchiveTo(archivePath, tmpDir)
    expect(result.success).toBe(false)
    expect(result.reason).toBe('tar exited with code 2')
  })

  it('列举输出超过 4MB 后不再继续拼接但仍可解压', async () => {
    holder.plan = [
      { kind: 'exit', code: 0, stdoutChunks: ['a'.repeat(4_000_000), 'ignored'] },
      { kind: 'exit', code: 0 }
    ]
    const result = await extractArchiveTo(archivePath, tmpDir)
    expect(result.success).toBe(true)
    expect(result.extracted).toBe(true)
  })

  it('列举时 tar 不存在归为 tar_not_available 并按 0 跳过数继续', async () => {
    holder.plan = [{ kind: 'error', code: 'ENOENT' }, { kind: 'exit', code: 0 }]
    const result = await extractArchiveTo(archivePath, tmpDir)
    expect(result).toEqual({ success: true, extracted: true, targetDir: tmpDir, skipped: 0 })
  })

  it('列举非零退出且没有 stderr 时回退退出码文案并继续解压', async () => {
    holder.plan = [{ kind: 'exit', code: 1 }, { kind: 'exit', code: 0 }]
    const result = await extractArchiveTo(archivePath, tmpDir)
    expect(result).toEqual({ success: true, extracted: true, targetDir: tmpDir, skipped: 0 })
  })
})
