import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Aria2Client } from './aria2Client'
import type { Aria2Config } from '@/types/aria2'

const h = vi.hoisted(() => ({
  post: vi.fn(),
  created: [] as Array<{ baseURL?: string, timeout?: number }>
}))

vi.mock('axios', () => {
  const axios = {
    create: (options: { baseURL?: string, timeout?: number }) => {
      h.created.push(options)
      return { post: h.post }
    },
    isAxiosError: (error: unknown) => Boolean(error && (error as { isAxiosError?: boolean }).isAxiosError)
  }
  return { default: axios }
})

class FakeWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  url: string
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }
}

const BASE_CONFIG = { host: '127.0.0.1', port: 6800, protocol: 'http' as const }

async function connectedClient(config: Partial<Aria2Config> = {}) {
  const client = new Aria2Client({ ...BASE_CONFIG, ...config })
  const pending = client.connectWebSocket()
  const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!
  socket.open()
  await pending
  return { client, socket }
}

beforeEach(() => {
  vi.useFakeTimers()
  h.created.length = 0
  h.post.mockReset()
  h.post.mockResolvedValue({ data: { result: 'ok' } })
  FakeWebSocket.instances.length = 0
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('coverage3: aria2Client websocket edge branches', () => {
  it('ignores messages that are neither responses nor notifications', async () => {
    const { client } = await connectedClient()
    const emit = vi.spyOn(client as any, 'emit')
    ;(client as any).handleWebSocketMessage({})
    expect(emit).not.toHaveBeenCalled()
  })

  it('timeout callback is a no-op when the pending request was already removed', async () => {
    const { client } = await connectedClient()
    const promise = client.callWebSocket('aria2.getVersion')
    ;(client as any).pendingRequests.clear()
    vi.advanceTimersByTime(10000)
    expect((client as any).pendingRequests.size).toBe(0)
    // 清理避免悬挂
    void promise.catch(() => {})
  })

  it('send throwing a non-Error rejects with a normalized Error', async () => {
    const { client, socket } = await connectedClient()
    socket.send = () => {
      throw 'socket closed'
    }
    await expect(client.callWebSocket('aria2.getVersion')).rejects.toThrow('WebSocket send failed')
  })

  it('off ignores listeners that are not registered', async () => {
    const { client } = await connectedClient()
    const registered = vi.fn()
    client.on('notification', registered)
    client.off('notification', vi.fn())
    ;(client as any).handleWebSocketMessage({ method: 'aria2.onDownloadStart', params: [] })
    expect(registered).toHaveBeenCalledTimes(1)
  })
})
