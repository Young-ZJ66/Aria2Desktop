import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * add.ts 的职责是"把 URL 解析成目标目录 + 文件名"。
 * 地址安全（SSRF）由 downloadNameProbe 内部逐跳做 DNS 全地址校验，
 * 这里用 mock 验证调用关系，不依赖真实网络。
 */
const h = vi.hoisted(() => {
  const state = {
    settings: {} as Record<string, unknown>,
    probeCalls: [] as string[],
    probed: '' as string,
    conflict: { conflict: false, fileName: '' } as { conflict: boolean; fileName: string },
    rpcCalls: [] as Array<Record<string, unknown>>
  }
  return { state }
})

vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => h.state.settings
}))

vi.mock('../../utils/activeRpcConfig', () => ({
  activeRpcOptions: () => ({
    host: '127.0.0.1',
    port: 6800,
    protocol: 'http',
    path: '/jsonrpc',
    secret: ''
  })
}))

vi.mock('../../utils/aria2Rpc', () => ({
  callAria2Rpc: async (options: Record<string, unknown>) => {
    h.state.rpcCalls.push(options)
    return 'gid-test-1'
  }
}))

vi.mock('../../utils/downloadNameProbe', () => ({
  probeDownloadFileName: async (url: string) => {
    h.state.probeCalls.push(url)
    return h.state.probed
  },
  resolveConflictingFileName: () => h.state.conflict
}))

import { buildAdd, resolveForUrl, type AddHost } from './add'

function makeHost(): AddHost & { logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } } {
  return {
    logger: {
      info: vi.fn(),
      warn: vi.fn()
    }
  } as unknown as AddHost & { logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } }
}

describe('resolveForUrl 的文件名来源与探测', () => {
  beforeEach(() => {
    h.state.settings = {
      download: { defaultDir: 'D:\\Downloads' },
      category: { autoClassify: true, categories: [] }
    }
    h.state.probeCalls = []
    h.state.probed = ''
    h.state.conflict = { conflict: false, fileName: '' }
  })

  it('调用方给了带扩展名的文件名时直接采用，不再探测', async () => {
    const resolved = await resolveForUrl('https://pan.example.com/file/abc123', 'movie.mkv')

    expect(resolved.fileName).toBe('movie.mkv')
    expect(h.state.probeCalls).toEqual([])
  })

  it('URL 末段带扩展名时直接采用，不再探测', async () => {
    const resolved = await resolveForUrl('https://pan.example.com/file/pkg.zip', '')

    expect(resolved.fileName).toBe('pkg.zip')
    expect(h.state.probeCalls).toEqual([])
  })

  it('URL 没有扩展名时探测，用探测到的文件名替换 URL 末段', async () => {
    h.state.probed = '真实文件.rar'

    const resolved = await resolveForUrl('https://pan.example.com/file/abc123', '')

    expect(h.state.probeCalls).toEqual(['https://pan.example.com/file/abc123'])
    expect(resolved.fileName).toBe('真实文件.rar')
  })

  it('探测失败（空串）时保留 URL 末段作为文件名', async () => {
    h.state.probed = ''

    const resolved = await resolveForUrl('https://www.example.com/download', '')

    expect(h.state.probeCalls).toEqual(['https://www.example.com/download'])
    expect(resolved.fileName).toBe('download')
  })

  it('地址安全校验由 probeDownloadFileName 负责（探测是唯一发请求的地方）', async () => {
    // add.ts 不再自己判一次地址：真正的门禁紧贴发请求的那一步（probe 内逐跳 DNS 校验）。
    // 这里断言无扩展名的 URL 一定进入探测，探测函数对不安全目标会返回空串。
    const resolved = await resolveForUrl('http://127.0.0.1/secret', '')

    expect(h.state.probeCalls).toEqual(['http://127.0.0.1/secret'])
    expect(resolved.fileName).toBe('secret')
  })

  it('重名时把带序号的新名字放进 out，原文件名保留在 fileName', async () => {
    h.state.conflict = { conflict: true, fileName: 'pkg (1).zip' }

    const resolved = await resolveForUrl('https://pan.example.com/file/pkg.zip', '')

    expect(resolved.fileName).toBe('pkg.zip')
    expect(resolved.conflict).toBe(true)
    expect(resolved.out).toBe('pkg (1).zip')
  })
})

describe('buildAdd 的下发参数', () => {
  beforeEach(() => {
    h.state.settings = {
      download: { defaultDir: 'D:\\Downloads', maxConnectionPerServer: 5, minSplitSize: '1M' },
      category: { autoClassify: true, categories: [] }
    }
    h.state.probeCalls = []
    h.state.probed = ''
    h.state.conflict = { conflict: false, fileName: '' }
    h.state.rpcCalls = []
  })

  it('拒绝不支持的 URL 协议，且不调用 aria2', async () => {
    const result = await buildAdd(makeHost(), 'file:///etc/passwd', '', {})

    expect(result.status).toBe(400)
    expect(result.payload.code).toBe('invalid_url')
    expect(h.state.rpcCalls).toEqual([])
  })

  it('用解析出的文件名作为 out 下发，并带上用户设置里的下载参数', async () => {
    const host = makeHost()

    // rawHeaders 是扩展传来的 "Name: value" 数组，必须经 sanitizeRequestHeaders 白名单过滤
    const result = await buildAdd(host, 'https://pan.example.com/file/pkg.zip', '', [
      'Referer: https://pan.example.com/',
      'User-Agent: Mozilla/5.0',
      'Cookie: sid=abc'
    ])

    expect(result.status).toBe(200)
    expect(result.payload.gid).toBe('gid-test-1')
    expect(h.state.rpcCalls).toHaveLength(1)
    const call = h.state.rpcCalls[0]
    expect(call.method).toBe('aria2.addUri')
    const params = call.params as [string[], Record<string, unknown>]
    expect(params[0]).toEqual(['https://pan.example.com/file/pkg.zip'])
    expect(params[1].out).toBe('pkg.zip')
    expect(params[1].dir).toBe('D:\\Downloads')
    expect(params[1]['max-connection-per-server']).toBe('5')
    expect(params[1].referer).toBe('https://pan.example.com/')
    expect(params[1]['user-agent']).toBe('Mozilla/5.0')
    expect(params[1].header).toEqual(['cookie: sid=abc'])
    expect(host.logger.info).toHaveBeenCalledTimes(1)
  })
})
