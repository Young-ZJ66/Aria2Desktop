/**
 * fileHandlers 补测：直接调用 registerFileHandlers 注册的通道，覆盖协议兜底、非字符串、
 * 下载目录回退、shell.openPath 失败、非 Windows 分支与 ENOENT 修复失败。
 */
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  options: new Map<string, any>(),
  downloadsPath: 'C:/Downloads',
  settings: null as any,
  baseDir: 'C:/Downloads',
  allowedTarget: true,
  insideRoot: true,
  isPathInside: true,
  probeName: 'probe.bin',
  extractResult: { success: true, extracted: true },
  openPathError: '',
  statPaths: new Map<string, any>(),
  trashPaths: [] as string[],
  repaired: null as string | null,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

function err(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException
  error.code = code
  return error
}

vi.mock('electron', () => ({
  app: { getPath: () => state.downloadsPath },
  shell: {
    openExternal: vi.fn(async () => undefined),
    showItemInFolder: vi.fn(),
    openPath: vi.fn(async () => state.openPathError),
    trashItem: vi.fn(async (p: string) => {
      state.trashPaths.push(p)
    })
  }
}))

vi.mock('fs', () => ({
  existsSync: (p: string) => state.statPaths.has(p) && state.statPaths.get(p) !== 'missing',
  promises: {
    stat: async (p: string) => {
      const value = state.statPaths.get(p)
      if (value instanceof Error) throw value
      if (value === 'missing') throw err('ENOENT')
      if (value === 'dir') return { isFile: () => false, isDirectory: () => true }
      return { isFile: () => true, isDirectory: () => false }
    },
    realpath: async (p: string) => p,
    statfs: async () => ({ bavail: 2, bsize: 1024, blocks: 10 })
  }
}))

vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => state.settings }))
vi.mock('../../utils/downloadNameProbe', () => ({
  probeDownloadFileName: async () => state.probeName,
  resolveConflictingFileName: async () => ({ fileName: 'renamed.bin', conflict: true })
}))
vi.mock('../../utils/externalUrlCore', () => ({ isAllowedExternalUrl: () => false }))
vi.mock('../../utils/pathRepair', () => ({ undoDuplicatedSegment: () => state.repaired }))
vi.mock('../../utils/pathContainment', () => ({ isPathInside: () => state.isPathInside }))
vi.mock('../../services/archiveService', () => ({ extractArchive: async () => state.extractResult }))
vi.mock('../../services/upnpService', () => ({
  upnpService: {
    getStatus: () => ({ state: 'idle' }),
    mapNow: async () => ({ state: 'ok', ports: [6881] })
  }
}))
vi.mock('./shared', () => ({
  isAllowedFileTarget: async () => state.allowedTarget,
  isInsideDownloadRoot: async () => state.insideRoot,
  resolveAllowedFileRoots: async () => [],
  resolveBaseDownloadDir: () => state.baseDir,
  logger: state.log
}))

const { registerFileHandlers } = await import('./fileHandlers')

const ctx = {
  handle(channel: string, handler: (...args: any[]) => any, options?: any) {
    state.handlers.set(channel, handler)
    if (options) state.options.set(channel, options)
  },
  getMainWindow: () => null
}

registerFileHandlers(ctx as never)

function call(channel: string, ...args: any[]): Promise<any> {
  return state.handlers.get(channel)!({}, ...args)
}

const realPlatform = process.platform

beforeEach(() => {
  state.settings = null
  state.baseDir = 'C:/Downloads'
  state.allowedTarget = true
  state.insideRoot = true
  state.isPathInside = true
  state.probeName = 'probe.bin'
  state.extractResult = { success: true, extracted: true }
  state.openPathError = ''
  state.statPaths = new Map()
  state.trashPaths = []
  state.repaired = null
  for (const fn of Object.values(state.log)) fn.mockReset()
})

afterEach(() => {
  Object.defineProperty(process, 'platform', { configurable: true, value: realPlatform })
})

describe('fileHandlers 补测：协议兜底与路径边界', () => {
  it('外链没有协议时记录「无协议」，非字符串时记录类型名', async () => {
    const noProtocol = await call('open-external-url', 'not a url')
    expect(noProtocol).toEqual({ success: false, error: 'url_not_allowed' })

    const nonString = await call('open-external-url', 123)
    expect(nonString).toEqual({ success: false, error: 'url_not_allowed' })

    const messages = state.log.warn.mock.calls.map(callArgs => callArgs.join(' ')).join('\n')
    expect(messages).toContain('(无协议)')
    expect(messages).toContain('number')
  })

  it('open-file 在 shell.openPath 返回错误时转为失败结果', async () => {
    state.statPaths.set('C:\\Downloads\\a.txt', 'file')
    state.openPathError = 'no handler'

    const result = await call('open-file', 'C:\\Downloads\\a.txt')

    expect(result).toEqual({ success: false, error: 'no handler' })
  })

  it('archive-extract 在设置缺失且基础目录为空时回退系统下载目录', async () => {
    state.baseDir = ''

    const result = await call('archive-extract', 'C:\\Downloads\\a.zip')

    expect(result).toEqual({ success: true, extracted: true })
    expect(state.options.get('archive-extract').failureValue.reason).toBe('Unauthorized')
  })

  it('delete-files 在设置缺失时回退系统下载目录并删除文件', async () => {
    state.baseDir = ''
    state.statPaths.set('C:\\Downloads\\a.txt', 'file')

    const result = await call('delete-files', ['C:\\Downloads\\a.txt'])

    expect(result.success).toBe(true)
    expect(result.results[0]).toEqual({ path: 'C:\\Downloads\\a.txt', success: true })
    expect(state.trashPaths).toHaveLength(1)
  })

  it('非 Windows 下大小写不敏感逻辑走 else 分支且任务目录被放宽', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    state.settings = { aria2: { dir: '/downloads' } }
    state.baseDir = '/downloads'
    state.statPaths.set('/downloads/sub/a.txt', 'file')

    const result = await call('delete-files', ['/downloads/sub/a.txt'], '/downloads/sub')

    expect(result.success).toBe(true)
    expect(result.results[0].success).toBe(true)
  })

  it('原路径与修正路径都不存在时按 missing 计为成功', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    state.settings = { aria2: { dir: '/downloads' } }
    state.baseDir = '/downloads'
    const missing = path.resolve('/downloads/missing.txt')
    const fixed = path.resolve('/downloads/fixed.txt')
    state.repaired = fixed
    state.statPaths.set(missing, 'missing')
    state.statPaths.set(fixed, 'missing')

    const result = await call('delete-files', ['/downloads/missing.txt'])

    expect(result.success).toBe(true)
    expect(result.results[0]).toEqual({ path: '/downloads/missing.txt', success: true, missing: true })
    expect(state.trashPaths).toHaveLength(0)
  })

  it('原路径缺失且修正路径 stat 抛非 ENOENT 时把修复错误作为失败返回', async () => {
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    state.settings = { aria2: { dir: '/downloads' } }
    state.baseDir = '/downloads'
    const missing = path.resolve('/downloads/missing.txt')
    const fixed = path.resolve('/downloads/fixed.txt')
    state.repaired = fixed
    state.statPaths.set(missing, 'missing')
    state.statPaths.set(fixed, err('EACCES'))

    const result = await call('delete-files', ['/downloads/missing.txt'])

    expect(result.success).toBe(true)
    expect(result.results[0].success).toBe(false)
    expect(result.results[0].error).toContain('EACCES')
  })
})
