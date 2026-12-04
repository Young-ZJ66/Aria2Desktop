import { beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'

const h = vi.hoisted(() => ({
  state: {
    read: null as null | ((uri: string) => Promise<unknown>),
    prompt: null as null | ((name: string, args: unknown) => Promise<unknown>)
  }
}))

vi.mock('./mcpResources', () => ({
  readMcpResource: (uri: string) => h.state.read!(uri),
  getMcpPrompt: (name: string, args: unknown) => h.state.prompt!(name, args)
}))
vi.mock('./mcpTools', () => ({ callMcpTool: vi.fn() }))

import { handleMcpRequest, type McpHost } from './mcpProtocol'
import { callMcpTool } from './mcpTools'
import type { ExtensionRequestAuth } from '../../utils/extensionApiCore'

const res = {} as http.ServerResponse

function makeHost() {
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    send: vi.fn(),
    deps: { getAppVersion: () => '1.5.1' }
  } as unknown as McpHost & { send: ReturnType<typeof vi.fn>; logger: { warn: ReturnType<typeof vi.fn> } }
}

function auth(scopes: ExtensionRequestAuth['scopes']): ExtensionRequestAuth {
  return { ok: true, via: 'token', scopes, record: null }
}

beforeEach(() => {
  h.state.read = async (uri) => [{ uri, mimeType: 'application/json', text: '{}' }]
  h.state.prompt = async (name) => ({ messages: [{ role: 'user', content: { type: 'text', text: name } }] })
})

describe('resources/read：scope 闸门与错误翻译', () => {
  it('缺少 tasks:read 时返回 403 且不读取资源', async () => {
    const host = makeHost()
    const read = vi.fn()
    h.state.read = read
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'aria2://status/global' } }, res, auth(['download:add']))
    expect(read).not.toHaveBeenCalled()
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'insufficient_scope', error: 'Forbidden' })
    expect(host.logger.warn).toHaveBeenCalledWith('扩展 token 缺少 scope：tasks:read')
  })

  it('uri 非字符串时用空串查询，未知资源翻译为 invalidParams', async () => {
    const host = makeHost()
    const read = vi.fn(async () => {
      throw new Error('Unknown resource URI: ')
    })
    h.state.read = read
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 'r1', method: 'resources/read', params: { uri: 7 } }, res, auth(null))
    expect(read).toHaveBeenCalledWith('')
    expect(host.send).toHaveBeenCalledWith(res, 200, {
      jsonrpc: '2.0',
      id: 'r1',
      error: { code: -32602, message: 'Unknown resource URI: ' }
    })
  })

  it('合法 uri 时返回 contents', async () => {
    const host = makeHost()
    const contents = [{ uri: 'aria2://tasks/active', mimeType: 'application/json', text: '[]' }]
    h.state.read = async () => contents
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'aria2://tasks/active' } }, res, auth(null))
    expect(host.send).toHaveBeenCalledWith(res, 200, { jsonrpc: '2.0', id: 2, result: { contents } })
  })

  it('抛出的值不是 Error 时用 String 翻译', async () => {
    const host = makeHost()
    h.state.read = async () => {
      throw 'plain failure'
    }
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'aria2://x' } }, res, auth(null))
    expect(host.send).toHaveBeenCalledWith(res, 200, {
      jsonrpc: '2.0',
      id: 3,
      error: { code: -32602, message: 'plain failure' }
    })
  })
})

describe('prompts/get：scope 闸门与错误翻译', () => {
  it('缺少 tasks:read 时返回 403 且不生成提示词', async () => {
    const host = makeHost()
    const prompt = vi.fn()
    h.state.prompt = prompt
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: 'download_summary' } }, res, auth([]))
    expect(prompt).not.toHaveBeenCalled()
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'insufficient_scope', error: 'Forbidden' })
  })

  it('name 非字符串时用空串查询，未知提示词翻译为 invalidParams', async () => {
    const host = makeHost()
    const prompt = vi.fn(async () => {
      throw new Error('Unknown prompt: ')
    })
    h.state.prompt = prompt
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 5, method: 'prompts/get', params: { name: 7 } }, res, auth(null))
    expect(prompt).toHaveBeenCalledWith('', undefined)
    expect(host.send).toHaveBeenCalledWith(res, 200, {
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32602, message: 'Unknown prompt: ' }
    })
  })

  it('合法 name 时返回提示词结果', async () => {
    const host = makeHost()
    const result = { messages: [{ role: 'user', content: { type: 'text', text: 'summary' } }] }
    h.state.prompt = async () => result
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'download_summary', arguments: { status: 'active' } } }, res, auth(null))
    expect(host.send).toHaveBeenCalledWith(res, 200, { jsonrpc: '2.0', id: 6, result })
  })

  it('抛出的值不是 Error 时用 String 翻译', async () => {
    const host = makeHost()
    h.state.prompt = async () => {
      throw 'prompt plain'
    }
    await handleMcpRequest(host, { jsonrpc: '2.0', id: 7, method: 'prompts/get', params: { name: 'download_summary' } }, res, auth(null))
    expect(host.send).toHaveBeenCalledWith(res, 200, {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32602, message: 'prompt plain' }
    })
  })
})

describe('tools/call：删除类工具的 scope 闸门', () => {
  const DEFAULT_PAIRED: ExtensionRequestAuth['scopes'] = ['download:add', 'tasks:read', 'tasks:control', 'stream:control']

  beforeEach(() => {
    vi.mocked(callMcpTool).mockReset()
  })

  it.each(['remove_task', 'purge_download_result'])(
    '默认配对 scope（无 tasks:delete）调用 %s 返回 403 且不执行',
    async (toolName) => {
      const host = makeHost()
      await handleMcpRequest(
        host,
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: toolName, arguments: { gid: 'g1', confirm: true } } },
        res,
        auth(DEFAULT_PAIRED)
      )
      expect(callMcpTool).not.toHaveBeenCalled()
      expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'insufficient_scope', error: 'Forbidden' })
    }
  )

  it('带 tasks:delete 的令牌可以执行 remove_task', async () => {
    vi.mocked(callMcpTool).mockResolvedValueOnce({ ok: true, gid: 'g1' } as never)
    const host = makeHost()
    await handleMcpRequest(
      host,
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'remove_task', arguments: { gid: 'g1', confirm: true } } },
      res,
      auth([...DEFAULT_PAIRED, 'tasks:delete'])
    )
    expect(callMcpTool).toHaveBeenCalledWith({ logger: host.logger }, 'remove_task', { gid: 'g1', confirm: true })
    expect(host.send).toHaveBeenCalledWith(res, 200, { jsonrpc: '2.0', id: 12, result: { ok: true, gid: 'g1' } })
  })
})
