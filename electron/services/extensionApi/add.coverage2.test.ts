import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  state: {
    settings: undefined as Record<string, unknown> | undefined,
    probed: '' as string,
    conflict: { conflict: false, fileName: '' } as { conflict: boolean; fileName: string },
    rpcCalls: [] as Array<Record<string, unknown>>,
    rpcError: null as unknown
  }
}))

vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.state.settings }))
vi.mock('../../utils/activeRpcConfig', () => ({
  activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800, protocol: 'http', path: '/jsonrpc', secret: '' })
}))
vi.mock('../../utils/aria2Rpc', () => ({
  callAria2Rpc: async (options: Record<string, unknown>) => {
    h.state.rpcCalls.push(options)
    if (h.state.rpcError) throw h.state.rpcError
    return 'gid-test-1'
  }
}))
vi.mock('../../utils/downloadNameProbe', () => ({
  probeDownloadFileName: async () => h.state.probed,
  resolveConflictingFileName: () => h.state.conflict
}))

import { buildAdd, resolveForUrl, type AddHost } from './add'

function makeHost(): AddHost & { logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } } {
  return { logger: { info: vi.fn(), warn: vi.fn() } } as unknown as AddHost & {
    logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> }
  }
}

beforeEach(() => {
  h.state.settings = undefined
  h.state.probed = ''
  h.state.conflict = { conflict: false, fileName: '' }
  h.state.rpcCalls = []
  h.state.rpcError = null
})

describe('resolveForUrl 的设置缺省分支', () => {
  it('settings 缺失时使用空分类、空基目录，文件名仍从 URL 末段取得', async () => {
    const resolved = await resolveForUrl('https://example.com/file.bin', undefined)
    expect(resolved).toMatchObject({ url: 'https://example.com/file.bin', fileName: 'file.bin', dir: '', category: 'general', conflict: false, out: '' })
  })

  it('autoClassify 为 false 时无视文件名扩展名，按 general 分类', async () => {
    h.state.settings = {
      category: { autoClassify: false, categories: [{ id: 'video', dir: 'video', extensions: ['mkv'] }] },
      download: { defaultDir: 'D:\\Downloads' }
    }
    const resolved = await resolveForUrl('https://example.com/movie.mkv', 'movie.mkv')
    expect(resolved.category).toBe('general')
    expect(resolved.fileName).toBe('movie.mkv')
  })
})

describe('buildAdd 的缺省分支', () => {
  it('settings 缺失时不设置 dir、其他下载选项也为空', async () => {
    const host = makeHost()
    const result = await buildAdd(host, 'https://example.com/file.bin', '', {})
    expect(result.status).toBe(200)
    const options = (h.state.rpcCalls[0].params as [string[], Record<string, unknown>])[1]
    expect(options).toEqual({ out: 'file.bin' })
  })

  it('URL 根路径且探测为空时 out 为空，不写 out 也不告警', async () => {
    const host = makeHost()
    h.state.probed = ''
    const result = await buildAdd(host, 'https://example.com/', '', {})
    expect(result.status).toBe(200)
    const options = (h.state.rpcCalls[0].params as [string[], Record<string, unknown>])[1]
    expect(options.out).toBeUndefined()
    expect(host.logger.warn).not.toHaveBeenCalled()
  })

  it('没有请求头时日志不追加“携带”说明', async () => {
    h.state.settings = { download: { defaultDir: 'D:\\Downloads' }, category: { categories: [] } }
    const host = makeHost()
    await buildAdd(host, 'https://example.com/pkg.zip', '', null)
    expect(host.logger.info).toHaveBeenCalledWith('已代扩展创建任务 gid-test-1（general）')
  })

  it('只携带普通请求头时日志说明请求头条数，不追加 Referer/UA 说明', async () => {
    h.state.settings = { download: { defaultDir: 'D:\\Downloads' }, category: { categories: [] } }
    const host = makeHost()
    await buildAdd(host, 'https://example.com/pkg.zip', '', ['X-Test: 1'])
    expect(host.logger.info).toHaveBeenCalledWith('已代扩展创建任务 gid-test-1（general，携带 1 条请求头）')
    const options = (h.state.rpcCalls[0].params as [string[], Record<string, unknown>])[1]
    expect(options.header).toEqual(['x-test: 1'])
  })

  it('RPC 抛出非 Error 值时用 String 翻译并返回 502', async () => {
    h.state.rpcError = 'engine down'
    h.state.settings = { download: { defaultDir: 'D:\\Downloads' }, category: { categories: [] } }
    const host = makeHost()
    const result = await buildAdd(host, 'https://example.com/pkg.zip', '', {})
    expect(result).toEqual({ status: 502, payload: { ok: false, code: 'engine_unavailable', error: 'engine down' } })
    expect(host.logger.warn).toHaveBeenCalledWith('代扩展创建任务失败: engine down')
  })
})

describe('buildAdd 幂等缓存容量上限', () => {
  it('缓存超过上限时按最旧顺序淘汰（while 循环删除）', async () => {
    h.state.settings = { download: { defaultDir: 'D:\\Downloads' }, category: { categories: [] } }
    const host = makeHost()
    const makeId = (i: number) => 'req-' + String(100000 + i)

    for (let i = 0; i < 1001; i += 1) {
      const result = await buildAdd(host, 'https://example.com/pkg.zip', '', {}, makeId(i))
      expect(result.status).toBe(200)
    }

    const rpcBefore = h.state.rpcCalls.length
    // 最旧的 makeId(0) 已被淘汰：再次提交会真的新建任务
    const evicted = await buildAdd(host, 'https://example.com/pkg.zip', '', {}, makeId(0))
    expect(h.state.rpcCalls.length).toBe(rpcBefore + 1)
    expect(evicted.payload.deduplicated).toBeUndefined()

    // 仍在缓存内的条目命中幂等缓存
    const cached = await buildAdd(host, 'https://example.com/pkg.zip', '', {}, makeId(500))
    expect(cached.payload.deduplicated).toBe(true)
  })

  it('缓存条目超过 TTL 后按过期清理（再次提交会重新建任务）', async () => {
    h.state.settings = { download: { defaultDir: 'D:\\Downloads' }, category: { categories: [] } }
    const host = makeHost()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000))
      const rpcBefore = h.state.rpcCalls.length
      const result = await buildAdd(host, 'https://example.com/pkg.zip', '', {}, 'ttl-000001')
      expect(result.status).toBe(200)
      expect(h.state.rpcCalls.length).toBe(rpcBefore + 1)
      expect(result.payload.deduplicated).toBeUndefined()

      // 立即再提交同 id：新条目未过 TTL，命中缓存
      const again = await buildAdd(host, 'https://example.com/pkg.zip', '', {}, 'ttl-000001')
      expect(again.payload.deduplicated).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
