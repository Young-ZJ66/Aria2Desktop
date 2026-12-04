import { describe, expect, it, vi } from 'vitest'

/**
 * fileHandlers 补测：open-task-dir 在引擎不可用且历史库也异常时，
 * 把 resolveTaskDir 抛出的错误转成字符串化失败结果（catch 分支）。
 */
const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>()
}))

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/Downloads' },
  shell: {
    openExternal: vi.fn(async () => undefined),
    showItemInFolder: vi.fn(),
    openPath: vi.fn(async () => ''),
    trashItem: vi.fn()
  }
}))
vi.mock('fs', () => ({
  existsSync: () => false,
  promises: {
    stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    realpath: async (p: string) => p,
    statfs: async () => ({ bavail: 1, bsize: 1, blocks: 1 })
  }
}))
vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => ({}) }))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({}) }))
vi.mock('../../utils/aria2Rpc', () => ({
  callAria2Rpc: async () => { throw new Error('engine down') }
}))
vi.mock('../../utils/downloadNameProbe', () => ({
  probeDownloadFileName: async () => '',
  resolveConflictingFileName: () => ({ conflict: false, fileName: '' })
}))
vi.mock('../../utils/externalUrlCore', () => ({ isAllowedExternalUrl: () => false }))
vi.mock('../../utils/pathRepair', () => ({ undoDuplicatedSegment: () => null }))
vi.mock('../../utils/pathContainment', () => ({ isPathInside: () => true }))
vi.mock('../../services/archiveService', () => ({ extractArchive: async () => ({ success: false }) }))
vi.mock('../../services/upnpService', () => ({
  upnpService: {
    getStatus: () => ({ state: 'idle' }),
    mapNow: async () => ({ state: 'idle', ports: [] })
  }
}))
vi.mock('./shared', () => ({
  isAllowedFileTarget: async () => true,
  isInsideDownloadRoot: async () => true,
  resolveAllowedFileRoots: async () => [],
  resolveBaseDownloadDir: () => 'C:/Downloads',
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}))

const { registerFileHandlers } = await import('./fileHandlers')

const ctx = {
  handle(channel: string, handler: (...args: any[]) => any) { state.handlers.set(channel, handler) },
  getMainWindow: () => null,
  getHistoryDatabase: () => { throw new Error('db boom') }
}

registerFileHandlers(ctx as never)

describe('fileHandlers 补测：open-task-dir 异常兜底', () => {
  it('引擎失败且历史库读取抛错时返回字符串化错误', async () => {
    const handler = state.handlers.get('open-task-dir')!
    const result = await handler({}, '0123456789abcdef')
    expect(result).toEqual({ success: false, error: 'Error: db boom' })
  })
})
