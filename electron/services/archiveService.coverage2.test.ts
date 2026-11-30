import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EventEmitter } from 'events'

/** archiveService 覆盖率补测：extractArchive 入口、stat 失败、readdir 失败与非 ENOENT 的 spawn 错误。 */
const holder = vi.hoisted(() => ({
  readdirThrows: false,
  plan: [] as Array<{ kind: 'exit', code: number, stdout?: string, stderr?: string } | { kind: 'error', code?: string }>,
  calls: [] as Array<{ args: string[] }>
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    default: actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      if (holder.readdirThrows) throw new Error('EACCES: permission denied')
      return actual.readdirSync(...args)
    }
  }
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
      const child = new Emitter() as EventEmitter & { stdout: EventEmitter, stderr: EventEmitter, kill: () => void }
      child.stdout = new Emitter()
      child.stderr = new Emitter()
      child.kill = vi.fn()
      const item = holder.plan.shift()
      setImmediate(() => {
        if (!item) { child.emit('exit', 0); return }
        if (item.kind === 'error') { child.emit('error', Object.assign(new Error('spawn failed'), { code: item.code })); return }
        if (item.stdout) child.stdout.emit('data', Buffer.from(item.stdout))
        if (item.stderr) child.stderr.emit('data', Buffer.from(item.stderr))
        child.emit('exit', item.code)
      })
      return child
    }
  }
})

import {
  extractArchive, extractArchiveTo, resolveArchiveArg, resolveTarCommandForTest,
  buildExtractArgs, pickTarCommand, parseArchiveEntries, countSkippedEntries, isExtractableArchive
} from './archiveService'

describe('archiveService 覆盖补测', () => {
  let tmpDir: string
  beforeEach(() => {
    holder.readdirThrows = false
    holder.plan = []
    holder.calls = []
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-cov2-'))
  })
  afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }) })

  it('extractArchive 委托到文件所在目录并成功解压', async () => {
    const file = path.join(tmpDir, 'ok.zip')
    fs.writeFileSync(file, 'zip')
    holder.plan = [{ kind: 'exit', code: 0, stdout: '' }, { kind: 'exit', code: 0 }]
    await expect(extractArchive(file)).resolves.toMatchObject({ success: true, extracted: true, targetDir: tmpDir })
    expect(holder.calls[0].args).toContain('-t')
    expect(holder.calls[1].args).toEqual(expect.arrayContaining(['-x', '-f', 'ok.zip']))
  })

  it('文件不存在返回 not_found', async () => {
    const file = path.join(tmpDir, 'missing.zip')
    await expect(extractArchiveTo(file, tmpDir)).resolves.toEqual({ success: false, extracted: false, reason: 'not_found' })
  })

  it('目标目录 readdir 失败时按空集合继续解压', async () => {
    const file = path.join(tmpDir, 'readdir.zip')
    fs.writeFileSync(file, 'zip')
    holder.readdirThrows = true
    holder.plan = [{ kind: 'exit', code: 0, stdout: '' }, { kind: 'exit', code: 0 }]
    await expect(extractArchiveTo(file, tmpDir)).resolves.toMatchObject({ success: true, extracted: true })
  })

  it('spawn 非 ENOENT 错误保留原始错误信息', async () => {
    const file = path.join(tmpDir, 'eacces.zip')
    fs.writeFileSync(file, 'zip')
    holder.plan = [{ kind: 'exit', code: 0, stdout: '' }, { kind: 'error', code: 'EACCES' }]
    await expect(extractArchiveTo(file, tmpDir)).resolves.toMatchObject({ success: false, reason: 'spawn failed' })
  })

  it('resolveArchiveArg 跨盘相对路径退回绝对路径', () => {
    if (process.platform !== 'win32') return
    expect(resolveArchiveArg('D:\\archives\\a.zip', 'C:\\target')).toBe('D:\\archives\\a.zip')
    expect(resolveArchiveArg('C:\\target\\a.zip', 'C:\\target')).toBe('a.zip')
  })

  it('resolveTarCommandForTest 在无 SystemRoot 与有盘符环境变量时均包含系统 tar 候选', () => {
    const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
    try {
      process.env.SystemRoot = 'Z:\\Windows'
      delete process.env.windir
      expect(resolveTarCommandForTest('win32')).toEqual(expect.arrayContaining(['Z:\\Windows\\System32\\tar.exe']))
      delete process.env.SystemRoot
      delete process.env.windir
      expect(resolveTarCommandForTest('win32').length).toBeGreaterThanOrEqual(2)
      // 默认参数走 process.platform：Linux CI 返回空数组也必须是数组
      expect(Array.isArray(resolveTarCommandForTest())).toBe(true)
    } finally {
      if (saved.SystemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved.SystemRoot
      if (saved.windir === undefined) delete process.env.windir; else process.env.windir = saved.windir
    }
  })

  it('纯函数覆盖平台与条目边界', () => {
    expect(pickTarCommand('linux', ['C:\\tar.exe'], () => true)).toBe('tar')
    expect(pickTarCommand('win32', ['C:\\tar.exe'], () => true)).toBe('C:\\tar.exe')
    expect(pickTarCommand('win32', ['C:\\tar.exe'], () => false)).toBe('tar.exe')
    expect(buildExtractArgs('a.zip', 'linux')).toEqual(['-x', '--skip-old-files', '-f', 'a.zip'])
    expect(buildExtractArgs('a.zip', 'win32')).toEqual(['-x', '-k', '-f', 'a.zip'])
    expect(parseArchiveEntries('a\r\nb/\r\n\r\n')).toEqual(['a', 'b'])
    expect(countSkippedEntries(['a', 'b'], tmpDir, candidate => candidate.endsWith('a'))).toBe(1)
    expect(isExtractableArchive('X.TAR.GZ')).toBe(true)
    expect(isExtractableArchive('x.rar')).toBe(false)
  })
})
