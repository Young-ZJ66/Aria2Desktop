import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  state: {
    settings: {} as Record<string, unknown>,
    rpcOptions: { host: '127.0.0.1', port: 6800, secret: 'secret' },
    rpcImpl: null as null | ((method: string, params: unknown[]) => Promise<unknown>),
    buildAdd: null as null | ((...args: unknown[]) => Promise<unknown>)
  }
}))

vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.state.settings }))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => h.state.rpcOptions }))
vi.mock('../../utils/aria2Rpc', () => ({
  callAria2Rpc: async (options: { method: string; params?: unknown[] }) =>
    h.state.rpcImpl!(options.method, options.params ?? [])
}))
vi.mock('./add', () => ({ buildAdd: (...args: unknown[]) => h.state.buildAdd!(...args) }))

import { callMcpTool } from './mcpTools'

const host = {
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
} as unknown as Parameters<typeof callMcpTool>[0]

function textOf(result: Record<string, unknown>): string {
  return (result.content as Array<{ text: string }>)[0].text
}

function useRpc(impl: (method: string, params: unknown[]) => unknown): void {
  h.state.rpcImpl = async (method, params) => impl(method, params)
}

beforeEach(() => {
  h.state.settings = {}
  h.state.rpcOptions = { host: '127.0.0.1', port: 6800, secret: 'secret' }
  h.state.rpcImpl = async (method) => {
    throw new Error('unexpected RPC ' + method)
  }
  h.state.buildAdd = async () => ({ status: 200, payload: {} })
  vi.clearAllMocks()
})

describe('add_download / resolve_and_download 参数边界', () => {
  it('add_download：url 必填且必须是字符串', async () => {
    expect(textOf(await callMcpTool(host, 'add_download', {}))).toBe('url is required')
    expect(textOf(await callMcpTool(host, 'add_download', { url: 7 }))).toBe('url must be a string')
  })

  it('add_download：拒绝非白名单 URL', async () => {
    const result = await callMcpTool(host, 'add_download', { url: 'file:///etc/passwd' })
    expect(textOf(result)).toBe('URL is not allowed (only http/https/ftp/sftp/magnet are supported)')
  })

  it('add_download：fileName 类型非法时报错', async () => {
    const result = await callMcpTool(host, 'add_download', { url: 'https://example.com/a.bin', fileName: 7 })
    expect(textOf(result)).toBe('fileName must be a string')
  })

  it('add_download：fileName 净化后为空则不设置 out，合法名则设置 out', async () => {
    const calls: Array<{ method: string; params: unknown[] }> = []
    useRpc((method, params) => {
      calls.push({ method, params })
      return 'gid-1'
    })

    expect(textOf(await callMcpTool(host, 'add_download', { url: 'https://example.com/a.bin', fileName: '..' }))).toBe('Download added. gid=gid-1')
    expect(calls[0].method).toBe('aria2.addUri')
    expect(calls[0].params).toEqual([['https://example.com/a.bin'], {}])

    expect(textOf(await callMcpTool(host, 'add_download', { url: 'https://example.com/a.bin', fileName: 'safe.bin' }))).toBe('Download added. gid=gid-1')
    expect(calls[1].params).toEqual([['https://example.com/a.bin'], { out: 'safe.bin' }])
  })

  it('resolve_and_download：url 与 fileName 的类型错误分支', async () => {
    expect(textOf(await callMcpTool(host, 'resolve_and_download', { url: 7 }))).toBe('url must be a string')
    expect(textOf(await callMcpTool(host, 'resolve_and_download', { url: 'https://example.com/a.bin', fileName: 7 }))).toBe('fileName must be a string')
  })

  it('resolve_and_download：buildAdd 失败时透出 error，缺 error 时用兜底文案', async () => {
    h.state.buildAdd = async () => ({ status: 400, payload: { error: 'Unsupported url' } })
    expect(textOf(await callMcpTool(host, 'resolve_and_download', { url: 'https://example.com/a.bin' }))).toBe('Unsupported url')

    h.state.buildAdd = async () => ({ status: 502, payload: {} })
    expect(textOf(await callMcpTool(host, 'resolve_and_download', { url: 'https://example.com/a.bin' }))).toBe('Failed to add download')
  })

  it('resolve_and_download：成功后把 payload 序列化返回', async () => {
    h.state.buildAdd = async () => ({ status: 200, payload: { ok: true, gid: 'g1' } })
    const result = await callMcpTool(host, 'resolve_and_download', { url: 'https://example.com/a.bin', fileName: 'a.bin' })
    expect(JSON.parse(textOf(result))).toEqual({ ok: true, gid: 'g1' })
  })
})

describe('list_tasks / get_download_overview 列表形状', () => {
  it('list_tasks：status/limit 非法时报错', async () => {
    expect(textOf(await callMcpTool(host, 'list_tasks', { status: 7 }))).toBe('status must be a string')
    expect(textOf(await callMcpTool(host, 'list_tasks', { limit: '10' }))).toBe('limit must be a number')
  })

  it('list_tasks：RPC 返回 null 时按空列表处理', async () => {
    useRpc(() => null)
    const result = await callMcpTool(host, 'list_tasks', { status: 'active' })
    expect(JSON.parse(textOf(result))).toEqual({ count: 0, tasks: [] })
  })

  it('list_tasks：waiting/all/default 三个分支都能返回任务', async () => {
    useRpc((method) => {
      if (method === 'aria2.tellWaiting' || method === 'aria2.tellStopped') {
        return [{ gid: 'g1', status: 'waiting', totalLength: '10', completedLength: '0', downloadSpeed: '0', files: [{ path: '/tmp/a.bin' }] }]
      }
      if (method === 'aria2.tellActive') {
        return [{ gid: 'g2', status: 'active', totalLength: '20', completedLength: '5', downloadSpeed: '3', files: [{ path: '/tmp/b.bin' }] }]
      }
      throw new Error('unexpected ' + method)
    })
    expect(JSON.parse(textOf(await callMcpTool(host, 'list_tasks', { status: 'waiting' }))).count).toBe(1)
    expect(JSON.parse(textOf(await callMcpTool(host, 'list_tasks', { status: 'all' }))).count).toBe(3)
    expect(JSON.parse(textOf(await callMcpTool(host, 'list_tasks', { status: 'default' }))).count).toBe(2)
  })

  it('get_download_overview：非数组行按空列表汇总', async () => {
    useRpc((method) => {
      if (method === 'aria2.getGlobalStat') return { downloadSpeed: '1', uploadSpeed: '0', numActive: '1', numWaiting: '0', numStopped: '2' }
      if (method === 'aria2.tellActive') return null
      return []
    })
    const parsed = JSON.parse(textOf(await callMcpTool(host, 'get_download_overview', {})))
    expect(parsed.global).toEqual({ downloadSpeed: '1', uploadSpeed: '0', numActive: '1', numWaiting: '0', numStopped: '2' })
    expect(parsed.active).toEqual([])
    expect(parsed.waiting).toEqual([])
    expect(parsed.stopped).toEqual([])
  })

  it('get_download_status：gid 非法、有 gid 与无 gid 三种形态', async () => {
    expect(textOf(await callMcpTool(host, 'get_download_status', { gid: 1 }))).toBe('gid must be a string')
    useRpc((method) => {
      if (method === 'aria2.tellStatus') return { gid: 'g1', status: 'active' }
      if (method === 'aria2.getGlobalStat') return { downloadSpeed: '5' }
      throw new Error('unexpected ' + method)
    })
    expect(JSON.parse(textOf(await callMcpTool(host, 'get_download_status', { gid: 'g1' })))).toEqual({ gid: 'g1', status: 'active' })
    expect(JSON.parse(textOf(await callMcpTool(host, 'get_download_status', {})))).toEqual({ downloadSpeed: '5' })
  })
})

describe('diagnose_task：建议分支与结果容错', () => {
  it('gid 为 null 时报类型错误', async () => {
    expect(textOf(await callMcpTool(host, 'diagnose_task', { gid: 7 }))).toBe('gid must be a string')
  })

  it('tellStatus 失败时抛出原始错误（外层 catch 翻译）', async () => {
    useRpc(() => {
      throw new Error('engine exploded')
    })
    expect(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' }))).toBe('engine exploded')
  })

  it('error 任务：servers 非数组、peers 请求失败时给错误建议与服务缺失提醒', async () => {
    useRpc((method) => {
      if (method === 'aria2.tellStatus') {
        return { totalLength: '100', completedLength: '50', status: 'error', errorCode: '404', errorMessage: undefined, downloadSpeed: 0, connections: 0, files: [] }
      }
      if (method === 'aria2.getServers') return 'not-an-array'
      if (method === 'aria2.getPeers') throw new Error('peers down')
      throw new Error('unexpected ' + method)
    })
    const parsed = JSON.parse(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' })))
    expect(parsed.progress).toBe(50)
    expect(parsed.serversCount).toBe(0)
    expect(parsed.peersCount).toBe(0)
    expect(parsed.suggestions).toEqual([
      'Download failed with errorCode=404: unknown error',
      'Check the source URL and retry; aria2 can usually resume a partially downloaded file.',
      'No file servers are reported; this is normal for BitTorrent tasks but suspicious for HTTP downloads.'
    ])
  })

  it('complete 任务：progress 为 null，不追加服务缺失提醒', async () => {
    useRpc((method) => {
      if (method === 'aria2.tellStatus') return { totalLength: '0', completedLength: '0', status: 'complete', errorMessage: 'done' }
      if (method === 'aria2.getServers') return []
      if (method === 'aria2.getPeers') return []
      throw new Error('unexpected ' + method)
    })
    const parsed = JSON.parse(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' })))
    expect(parsed.progress).toBeNull()
    expect(parsed.suggestions).toEqual(['Download completed; no action needed.'])
  })

  it('paused / waiting 任务各自给对应建议', async () => {
    useRpc((method) => {
      if (method === 'aria2.tellStatus') return { status: 'paused', totalLength: '10', completedLength: '0' }
      if (method === 'aria2.getServers') return [{ uri: 'https://example.com/a' }]
      if (method === 'aria2.getPeers') return []
      throw new Error('unexpected ' + method)
    })
    const paused = JSON.parse(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' })))
    expect(paused.suggestions).toEqual(['Task is paused; call resume_task to continue.'])

    useRpc((method) => {
      if (method === 'aria2.tellStatus') return { status: 'waiting', totalLength: '10', completedLength: '0' }
      if (method === 'aria2.getServers') return []
      if (method === 'aria2.getPeers') return []
      throw new Error('unexpected ' + method)
    })
    const waiting = JSON.parse(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' })))
    expect(waiting.suggestions).toEqual([
      'Task is queued; it starts when a concurrency slot is free.',
      'No file servers are reported; this is normal for BitTorrent tasks but suspicious for HTTP downloads.'
    ])
  })

  it('active 任务：无数据 / 有连接但零速 / 正常三种建议', async () => {
    const run = async (downloadSpeed: number, connections: number) => {
      useRpc((method) => {
        if (method === 'aria2.tellStatus') return { status: 'active', totalLength: '100', completedLength: '5', downloadSpeed, connections }
        if (method === 'aria2.getServers') return [{ uri: 'x' }]
        if (method === 'aria2.getPeers') return []
        throw new Error('unexpected ' + method)
      })
      const parsed = JSON.parse(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' })))
      return parsed.suggestions
    }
    expect(await run(0, 0)).toEqual(['No data is flowing: check the URL or wait for peers/servers.'])
    expect(await run(0, 2)).toEqual(['Connections exist but speed is 0: the server may be throttling or not sending data.'])
    expect(await run(10, 2)).toEqual(['Download is progressing normally.'])
  })

  it('任务字段全缺失时用空字符串/0 兜底', async () => {
    useRpc((method) => {
      if (method === 'aria2.tellStatus') return {}
      if (method === 'aria2.getServers') return []
      if (method === 'aria2.getPeers') return []
      throw new Error('unexpected ' + method)
    })
    const parsed = JSON.parse(textOf(await callMcpTool(host, 'diagnose_task', { gid: 'g1' })))
    expect(parsed.status).toBe('')
    expect(parsed.progress).toBeNull()
    expect(parsed.downloadSpeed).toBeUndefined()
    expect(parsed.connections).toBeUndefined()
    expect(parsed.suggestions).toEqual(['No file servers are reported; this is normal for BitTorrent tasks but suspicious for HTTP downloads.'])
  })
})

describe('change_task_position 与未知工具', () => {
  it('position 缺失或为 null 时明确报错', async () => {
    expect(textOf(await callMcpTool(host, 'change_task_position', { gid: 'g1' }))).toBe('position is required')
    expect(textOf(await callMcpTool(host, 'change_task_position', { gid: 'g1', position: null }))).toBe('position is required')
  })

  it('position 为负 / how 非法时拒绝，合法时调用 changePosition', async () => {
    expect(textOf(await callMcpTool(host, 'change_task_position', { gid: 'g1', position: -1 }))).toBe('position must be a non-negative number')
    expect(textOf(await callMcpTool(host, 'change_task_position', { gid: 'g1', position: 1, how: 7 }))).toBe('how must be POS_SET, POS_CUR or POS_END')
    expect(textOf(await callMcpTool(host, 'change_task_position', { gid: 'g1', position: 1, how: 'POS_MIDDLE' }))).toBe('how must be POS_SET, POS_CUR or POS_END')

    const calls: Array<{ method: string; params: unknown[] }> = []
    useRpc((method, params) => {
      calls.push({ method, params })
      return '3'
    })
    const result = await callMcpTool(host, 'change_task_position', { gid: 'g1', position: 2 })
    expect(textOf(result)).toBe('Task g1 moved; new position=3')
    expect(calls[0]).toEqual({ method: 'aria2.changePosition', params: ['g1', 2, 'POS_SET'] })
  })

  it('未知工具返回 Unknown tool 文本', async () => {
    const result = await callMcpTool(host, 'no_such_tool', {})
    expect(textOf(result)).toBe('Unknown tool: no_such_tool')
  })

  it('外层 catch：Error 取 message，非 Error 取 String', async () => {
    useRpc(() => {
      throw new Error('rpc boom')
    })
    expect(textOf(await callMcpTool(host, 'get_global_stats', {}))).toBe('rpc boom')

    h.state.rpcImpl = async () => {
      throw 'plain failure'
    }
    expect(textOf(await callMcpTool(host, 'get_global_stats', {}))).toBe('plain failure')
  })
})
