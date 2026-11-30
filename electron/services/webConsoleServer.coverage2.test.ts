import { describe, expect, it, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

const h = vi.hoisted(() => ({
  state: {
    settings: {} as Record<string, unknown>,
    throwSettings: false,
    fsThrow: false,
    networks: null as Record<string, unknown> | null,
    hostname: 'test-machine',
    logWarn: vi.fn(),
    logError: vi.fn(),
    rpc: vi.fn()
  }
}))
const state = h.state

function fakeServer() {
  const s = new EventEmitter() as unknown as Record<string, unknown>
  s.listening = true
  s.listen = (_port: number, _host: string, cb: () => void) => {
    cb()
    return s
  }
  s.close = (cb: () => void) => {
    cb()
    return s
  }
  s.closeIdleConnections = () => undefined
  s.closeAllConnections = () => undefined
  return s
}

vi.mock('electron', () => ({
  app: {
    getVersion: () => '1.5.1',
    getPath: (name: string) => (name === 'userData' ? '' : process.cwd()),
    getLocale: () => 'zh-CN'
  }
}))
vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: state.logWarn, error: state.logError } }))
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return { ...actual, default: { ...actual, createServer: () => fakeServer() }, createServer: () => fakeServer() }
})
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>()
  return { ...actual, default: { ...actual, createServer: () => fakeServer() }, createServer: () => fakeServer() }
})
vi.mock('node:tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:tls')>()
  return { ...actual, default: { ...actual, createSecureContext: () => ({}) }, createSecureContext: () => ({}) }
})
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const readFileSync = () => {
    if (state.fsThrow) throw 'disk exploded'
    return Buffer.from('mock-cert')
  }
  return { ...actual, default: { ...actual, readFileSync }, readFileSync }
})
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const networkInterfaces = () => state.networks ?? actual.networkInterfaces()
  const hostname = () => state.hostname
  return { ...actual, default: { ...actual, networkInterfaces, hostname }, networkInterfaces, hostname }
})
vi.mock('../utils/settingsAccessor', () => ({
  getSettingsFresh: () => {
    if (state.throwSettings) throw new Error('settings boom')
    return state.settings
  },
  saveSettings: vi.fn()
}))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: state.rpc }))
vi.mock('../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({}) }))
vi.mock('./http/webConsoleMetrics', () => ({
  buildStatusSnapshot: vi.fn(async () => ({})),
  buildQueueSnapshot: vi.fn(async () => ({}))
}))

const { WebConsoleServer } = await import('./webConsoleServer')

const MASTER = 'master-token-0123456789'

beforeEach(() => {
  state.settings = {}
  state.throwSettings = false
  state.fsThrow = false
  state.networks = null
  state.hostname = 'test-machine'
  state.logWarn.mockReset()
  state.logError.mockReset()
})

describe('webConsoleServer coverage2', () => {
  it('apply 上一次拒绝后仍能恢复，下一次调用继续执行（121/125）', async () => {
    const server = new WebConsoleServer() as unknown as { apply: () => Promise<Record<string, unknown>>; applyChain: Promise<unknown> }
    state.settings = {}
    state.throwSettings = true
    await expect(server.apply()).rejects.toThrow('settings boom')

    state.throwSettings = false
    state.settings = { webConsole: { enabled: false } }
    expect(await server.apply()).toEqual({ running: false, port: 0, token: '' })

    const queued = new WebConsoleServer() as unknown as { apply: () => Promise<Record<string, unknown>>; applyChain: Promise<unknown> }
    queued.applyChain = Promise.reject(new Error('previous run failed'))
    state.settings = { webConsole: { enabled: false } }
    expect(await queued.apply()).toEqual({ running: false, port: 0, token: '' })
  })

  it('presentedToken 兼容旧调用只取令牌原文（402）', () => {
    const server = new WebConsoleServer() as unknown as { presentedToken: (req: unknown) => string }
    expect(server.presentedToken({ headers: { authorization: 'Bearer legacy-token' } })).toBe('legacy-token')
    expect(server.presentedToken({ headers: {} })).toBe('')
  })

  it('isAllowedHostHeader 在 0.0.0.0 下放行本机 IPv4/主机名，拒绝外部与畸形 Host（438-449）', () => {
    const server = new WebConsoleServer() as unknown as { bindHost: string; isAllowedHostHeader: (host: string) => boolean }
    server.bindHost = '0.0.0.0'
    state.networks = {
      eth0: [
        { family: 'IPv6', internal: false, address: 'fe80::1' },
        { family: 'IPv4', internal: true, address: '127.0.0.1' },
        { family: 'IPv4', internal: false, address: '192.168.50.7' }
      ]
    }
    state.hostname = 'test-machine'
    expect(server.isAllowedHostHeader('192.168.50.7:6802')).toBe(true)
    expect(server.isAllowedHostHeader('test-machine')).toBe(true)
    expect(server.isAllowedHostHeader('localhost:6802')).toBe(true)
    expect(server.isAllowedHostHeader('evil.example')).toBe(false)
    expect(server.isAllowedHostHeader('bad host')).toBe(false)

    // 网卡列表为 undefined、主机名为空：仍按回环白名单工作
    state.networks = { eth0: undefined }
    state.hostname = ''
    expect(server.isAllowedHostHeader('127.0.0.1')).toBe(true)
  })

  it('getStatus 缺省端口/令牌/Token 数量回退（251/253/261）', () => {
    state.settings = {}
    const server = new WebConsoleServer() as unknown as { getStatus: () => Record<string, unknown> }
    const status = server.getStatus()
    expect(status).toMatchObject({ running: false, port: 6802, url: '', tls: false, token: '', tokensCount: 0 })

    state.settings = { webConsole: { token: 'configured-token' } }
    expect(server.getStatus().token).toBe('configured-token')
  })

  it('apply 使用默认端口 6802 启动（140）', async () => {
    state.settings = { webConsole: { enabled: true, token: MASTER, port: '' } }
    const server = new WebConsoleServer() as unknown as {
      apply: () => Promise<{ running: boolean; port: number; token: string }>
      stop: () => Promise<void>
    }
    const result = await server.apply()
    try {
      expect(result).toMatchObject({ running: true, port: 6802, token: MASTER })
    } finally {
      await server.stop()
    }
  })

  it('配置 HTTPS 证书时走 https.createServer 并标记 tls（202/254）', async () => {
    state.settings = {
      webConsole: {
        enabled: true,
        token: MASTER,
        port: 39811,
        tlsCertPath: '/abs/cert.pem',
        tlsKeyPath: '/abs/key.pem'
      }
    }
    const server = new WebConsoleServer() as unknown as {
      apply: () => Promise<{ running: boolean }>
      stop: () => Promise<void>
      getStatus: () => { tls: boolean; url: string }
    }
    const result = await server.apply()
    try {
      expect(result.running).toBe(true)
      expect(server.getStatus().tls).toBe(true)
      expect(server.getStatus().url.startsWith('https://')).toBe(true)
    } finally {
      await server.stop()
    }
  })

  it('加载 TLS 证书抛非 Error 时仍返回可读错误（297）', async () => {
    state.settings = {
      webConsole: {
        enabled: true,
        token: MASTER,
        port: 39812,
        tlsCertPath: '/abs/cert.pem',
        tlsKeyPath: '/abs/key.pem'
      }
    }
    state.fsThrow = true
    const server = new WebConsoleServer() as unknown as { apply: () => Promise<{ running: boolean; error?: string }> }
    const result = await server.apply()
    expect(result.running).toBe(false)
    expect(result.error).toContain('disk exploded')
  })

  it('细粒度令牌合法时启动并在 getStatus 统计数量（158 假分支/253）', async () => {
    state.settings = { webConsole: { enabled: true, token: MASTER, port: '', tokens: [{ id: 't1', token: 'good-scoped-token-123456', scopes: ['tasks:read'] }] } }
    const server = new WebConsoleServer() as unknown as {
      apply: () => Promise<{ running: boolean; port: number }>
      stop: () => Promise<void>
      getStatus: () => { tokensCount: number; token: string }
    }
    const result = await server.apply()
    try {
      expect(result).toMatchObject({ running: true, port: 6802 })
      expect(server.getStatus().tokensCount).toBe(1)
      expect(server.getStatus().token).toBe(MASTER)
    } finally {
      await server.stop()
    }
  })

  it('细粒度令牌缺 token 时拒绝启动（158）', async () => {
    state.settings = { webConsole: { enabled: true, token: MASTER, tokens: [{ id: 'broken' }] } }
    const server = new WebConsoleServer() as unknown as { apply: () => Promise<{ running: boolean; error?: string }> }
    const result = await server.apply()
    expect(result.running).toBe(false)
    expect(result.error).toContain('细粒度令牌')
  })
})
