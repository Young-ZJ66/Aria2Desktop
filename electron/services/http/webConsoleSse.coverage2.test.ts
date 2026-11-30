import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }))
vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.settings }))

const { MAX_SSE_BUFFER_BYTES, closeSseStreamsBySession, pushSseStatusFrame, writeSseChunk } = await import('./webConsoleSse')

type ClientState = { chunks: string[]; ended: boolean }

function makeClient(options: { writeResult?: boolean; writableLength?: number; throwOnWrite?: boolean } = {}) {
  const state: ClientState = { chunks: [], ended: false }
  const client: Record<string, unknown> = {
    writableLength: options.writableLength ?? 0,
    write(chunk: string) {
      if (options.throwOnWrite) throw new Error('socket hang up')
      state.chunks.push(String(chunk))
      return options.writeResult ?? true
    },
    end() {
      state.ended = true
      return client
    },
    on() {
      return client
    }
  }
  return { client: client as never, state }
}

function makeHost(overrides: Record<string, unknown> = {}) {
  const host = {
    sseClients: new Map<never, { token: string; ip: string; sessionId?: string }>(),
    sseTimer: null,
    sseLastBeat: Date.now(),
    sseLastAuthCheck: Date.now(),
    sseLastPayload: '',
    sendJson: vi.fn(),
    record: vi.fn(),
    buildStatusPayload: vi.fn(async () => ({ ok: true, tasks: [] })),
    isSessionActive: vi.fn(() => true),
    ...overrides
  }
  return host
}

describe('webConsoleSse coverage2', () => {
  it('推送前发现会话失效：删除连接、发 unauthorized 帧并记审计（114-122）', async () => {
    const host = makeHost()
    const { client, state } = makeClient()
    host.sseClients.set(client, { token: 't', ip: '1.2.3.4', sessionId: 'gone' })
    host.isSessionActive.mockReturnValue(false)
    await pushSseStatusFrame(host as never)
    expect(host.sseClients.size).toBe(0)
    expect(state.chunks[0]).toContain('session_revoked')
    expect(state.ended).toBe(true)
    expect(host.record).toHaveBeenCalledWith('1.2.3.4', 'auth', 'SSE 会话已退出，连接已断开', false)
  })

  it('会话有效时跳过吊销检查并正常推送状态帧', async () => {
    const host = makeHost()
    const { client, state } = makeClient()
    host.sseClients.set(client, { token: 't', ip: '1.2.3.4', sessionId: 'alive' })
    await pushSseStatusFrame(host as never)
    expect(state.chunks[0]).toContain('event: status')
    expect(host.record).not.toHaveBeenCalled()
  })

  it('状态快照抛非 Error 时推 error 帧且相同帧不重复（135）', async () => {
    const host = makeHost()
    const { client, state } = makeClient()
    host.sseClients.set(client, { token: 't', ip: '1.2.3.4' })
    host.buildStatusPayload.mockRejectedValue('boom')
    await pushSseStatusFrame(host as never)
    expect(state.chunks[0]).toContain('event: error')
    expect(state.chunks[0]).toContain('"error":"boom"')
    await pushSseStatusFrame(host as never)
    expect(state.chunks).toHaveLength(1)
  })

  it('writeSseChunk：write=false 且积压超过半数阈值即断开，积压小则保留（154）', () => {
    const host = makeHost()
    const slow = makeClient({ writeResult: false, writableLength: MAX_SSE_BUFFER_BYTES / 2 + 1 })
    const fast = makeClient({ writeResult: false, writableLength: 10 })
    host.sseClients.set(slow.client, { token: 't', ip: '9.9.9.9' })
    host.sseClients.set(fast.client, { token: 't', ip: '8.8.8.8' })
    writeSseChunk(host as never, 'data: x\n\n')
    expect(host.sseClients.has(slow.client)).toBe(false)
    expect(host.sseClients.has(fast.client)).toBe(true)
    expect(slow.state.ended).toBe(true)
    expect(host.record).toHaveBeenCalledWith('9.9.9.9', 'error', 'SSE 客户端写入积压，连接已断开', false)
  })

  it('writeSseChunk：write 抛错时移除连接但不影响其它订阅者', () => {
    const host = makeHost()
    const broken = makeClient({ throwOnWrite: true })
    const healthy = makeClient()
    host.sseClients.set(broken.client, { token: 't', ip: '7.7.7.7' })
    host.sseClients.set(healthy.client, { token: 't', ip: '6.6.6.6' })
    writeSseChunk(host as never, 'data: y\n\n')
    expect(host.sseClients.has(broken.client)).toBe(false)
    expect(host.sseClients.has(healthy.client)).toBe(true)
  })

  it('closeSseStreamsBySession：空 id 直接返回、不匹配跳过、匹配才断开（172/174）', () => {
    const host = makeHost()
    const first = makeClient()
    const second = makeClient()
    host.sseClients.set(first.client, { token: 't', ip: '1.1.1.1', sessionId: 's1' })
    host.sseClients.set(second.client, { token: 't', ip: '2.2.2.2', sessionId: 's2' })

    closeSseStreamsBySession(host as never, '')
    expect(host.sseClients.size).toBe(2)

    closeSseStreamsBySession(host as never, 'unknown')
    expect(host.sseClients.size).toBe(2)

    closeSseStreamsBySession(host as never, 's1')
    expect(host.sseClients.size).toBe(1)
    expect(host.sseClients.has(first.client)).toBe(false)
    expect(first.state.chunks[0]).toContain('session_revoked')
    expect(host.record).toHaveBeenCalledWith('1.1.1.1', 'auth', 'SSE 会话已退出，连接已断开', false)
  })
})
