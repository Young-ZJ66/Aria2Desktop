import { beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'

const h = vi.hoisted(() => ({
  state: {
    settings: undefined as Record<string, unknown> | undefined,
    pathname: '/api/status' as string | null,
    auth: { ok: true, via: 'secret' as string | null, record: null as null | Record<string, unknown> },
    authArg: null as null | Record<string, unknown>,
    scopeOk: true,
    denyScopes: [] as string[],
    readValue: {} as unknown,
    readError: null as unknown,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    send: vi.fn(),
    revoke: vi.fn(() => true),
    apply: vi.fn(),
    recordConnection: vi.fn()
  }
}))

vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.state.settings }))
vi.mock('../../utils/extensionApiCore', () => ({
  parseRequestPathname: () => h.state.pathname,
  isAuthorizedExtensionRequestWithToken: (arg: Record<string, unknown>) => {
    h.state.authArg = arg
    return h.state.auth
  },
  isAllowedDownloadUri: () => true
}))
vi.mock('../streamDownloadService', () => ({ listStreamTasks: () => [] }))
vi.mock('./body', () => ({
  readJsonBody: async () => {
    if (h.state.readError !== null) throw h.state.readError
    return h.state.readValue
  }
}))
vi.mock('./scope', () => ({
  // 可按 scope 名单独拒绝：用于验证某条路由是否真的多要了一道权限
  requireScope: vi.fn((...args: unknown[]) => !h.state.denyScopes.includes(String(args[3])) && h.state.scopeOk)
}))
vi.mock('./add', () => ({ resolveForUrl: vi.fn(), buildAdd: vi.fn() }))
vi.mock('./tasks', () => ({ buildStatusResponse: vi.fn(), buildTasksSnapshot: vi.fn(), applyTaskAction: vi.fn() }))
vi.mock('./stream', () => ({ startStreamForUrl: vi.fn(), applyStreamTaskAction: vi.fn() }))
vi.mock('./mcpProtocol', () => ({ handleMcpRequest: vi.fn() }))
vi.mock('./pairing', () => ({ handlePairingRequest: vi.fn() }))

import { handleExtensionRequest } from './routes'
import { requireScope } from './scope'
import { applyStreamTaskAction } from './stream'
import { buildAdd } from './add'

function makeHost() {
  return {
    logger: h.state.logger,
    send: h.state.send,
    store: () => ({ list: () => [], touch: vi.fn(), revoke: h.state.revoke }),
    apply: h.state.apply,
    recordExtensionConnection: h.state.recordConnection,
    deps: {}
  } as unknown as Parameters<typeof handleExtensionRequest>[0]
}

const res = {} as http.ServerResponse
function req(overrides: Record<string, unknown> = {}) {
  return { url: '/api/status', method: 'GET', headers: {}, ...overrides } as unknown as http.IncomingMessage
}

beforeEach(() => {
  h.state.settings = undefined
  h.state.pathname = '/api/status'
  h.state.auth = { ok: true, via: 'secret', record: null }
  h.state.authArg = null
  h.state.scopeOk = true
  h.state.denyScopes = []
  vi.mocked(requireScope).mockClear()
  vi.mocked(applyStreamTaskAction).mockClear()
  vi.mocked(buildAdd).mockReset()
  h.state.readValue = {}
  h.state.readError = null
  h.state.send.mockClear()
  h.state.logger.info.mockClear()
  h.state.logger.warn.mockClear()
  h.state.revoke.mockClear()
  h.state.apply.mockClear()
  h.state.recordConnection.mockClear()
})

describe('handleExtensionRequest 未覆盖分支', () => {
  it('请求目标无法解析时直接 400', async () => {
    h.state.pathname = null
    await handleExtensionRequest(makeHost(), req(), res)
    expect(h.state.send).toHaveBeenCalledWith(res, 400, { ok: false, code: 'bad_request', error: 'Bad Request' })
    expect(h.state.logger.warn).toHaveBeenCalledWith('拒绝无法解析的请求目标')
  })

  it('settings 缺失时密钥回退为空串', async () => {
    h.state.settings = undefined
    h.state.auth = { ok: false, via: null, record: null }
    await handleExtensionRequest(makeHost(), req({ headers: { origin: 'chrome-extension://abc' } }), res)
    expect(h.state.authArg).toMatchObject({ secret: '', tokens: [] })
    expect(h.state.send).toHaveBeenCalledWith(res, 401, { ok: false, code: 'unauthorized', error: 'Unauthorized' })
  })

  it('/api/task 读取请求体抛非 Error 时回退 Bad Request', async () => {
    h.state.pathname = '/api/task'
    h.state.readError = 'plain bad body'
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(h.state.send).toHaveBeenCalledWith(res, 400, { ok: false, code: 'bad_request', error: 'Bad Request' })
  })

  it('/api/stream-task 读取请求体抛非 Error 时回退 Bad Request', async () => {
    h.state.pathname = '/api/stream-task'
    h.state.readError = 'plain bad body'
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(h.state.send).toHaveBeenCalledWith(res, 400, { ok: false, code: 'bad_request', error: 'Bad Request' })
  })

  it('/api/stream-task remove 额外要求 tasks:delete，缺权限时不执行', async () => {
    h.state.pathname = '/api/stream-task'
    h.state.readValue = { action: 'remove', id: 's1' }
    h.state.denyScopes = ['tasks:delete']
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(requireScope).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), res, 'tasks:delete')
    expect(applyStreamTaskAction).not.toHaveBeenCalled()
  })

  it('/api/stream-task remove 带删除权限时执行；pause / resume 只要求 stream:control', async () => {
    h.state.pathname = '/api/stream-task'
    h.state.readValue = { action: 'remove', id: 's1' }
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(requireScope).toHaveBeenCalledTimes(2)
    expect(requireScope).toHaveBeenNthCalledWith(1, expect.anything(), expect.anything(), res, 'stream:control')
    expect(requireScope).toHaveBeenNthCalledWith(2, expect.anything(), expect.anything(), res, 'tasks:delete')
    expect(applyStreamTaskAction).toHaveBeenCalledWith('remove', 's1')
    for (const action of ['pause', 'resume']) {
      vi.mocked(requireScope).mockClear()
      h.state.readValue = { action, id: 's1' }
      await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
      expect(requireScope).toHaveBeenCalledTimes(1)
      expect(requireScope).toHaveBeenCalledWith(expect.anything(), expect.anything(), res, 'stream:control')
    }
  })

  it('/api/mcp 读取请求体抛非 Error 时回退 Bad Request', async () => {
    h.state.pathname = '/api/mcp'
    h.state.readError = 'plain bad body'
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(h.state.send).toHaveBeenCalledWith(res, 400, { ok: false, code: 'bad_request', error: 'Bad Request' })
  })

  it('/api/resolve 读取请求体抛非 Error 时回退 Bad Request', async () => {
    h.state.pathname = '/api/resolve'
    h.state.readError = 'plain bad body'
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(h.state.send).toHaveBeenCalledWith(res, 400, { ok: false, code: 'bad_request', error: 'Bad Request' })
  })

  it('/api/unpair 记录缺少名称与 id 时日志回退 unknown', async () => {
    h.state.pathname = '/api/unpair'
    h.state.auth = { ok: true, via: 'token', record: { token: 'tok-1', extensionName: '', extensionId: '' } }
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(h.state.revoke).toHaveBeenCalledWith('tok-1')
    expect(h.state.logger.info).toHaveBeenCalledWith('扩展主动解除配对（unknown）')
    expect(h.state.apply).toHaveBeenCalled()
    expect(h.state.send).toHaveBeenCalledWith(res, 200, { ok: true, revoked: true })
  })

  it('/api/add 透传 requestId 给 buildAdd（扩展重发同一请求时由 App 去重）', async () => {
    vi.mocked(buildAdd).mockResolvedValue({ status: 200, payload: { ok: true, gid: 'g1' } })
    h.state.pathname = '/api/add'
    h.state.readValue = { url: 'https://example.com/a.zip', requestId: 'req-dedupe-0009' }
    await handleExtensionRequest(makeHost(), req({ method: 'POST' }), res)
    expect(buildAdd).toHaveBeenCalledWith(expect.anything(), 'https://example.com/a.zip', undefined, undefined, 'req-dedupe-0009')
    expect(h.state.send).toHaveBeenCalledWith(res, 200, { ok: true, gid: 'g1' })
  })
})
