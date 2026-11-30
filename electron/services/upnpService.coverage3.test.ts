/**
 * upnpService 补测：端口选项缺省、SOAP 状态码缺失、外部 IP 缺失、删除映射失败回调、
 * 无效 SSDP Location 与 networkInterfaces 空列表。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  getMode: 'ok' as 'ok' | 'huge' | 'timeout' | 'error',
  soapPlan: [] as Array<'ok' | 'timeout' | 'error' | 'huge' | 'no-status' | 'no-ip'>,
  soapMode: 'ok' as 'ok' | 'timeout' | 'error' | 'huge',
  soapCalls: 0,
  rpcOptions: { 'bt-listen-port': '6881', 'dht-listen-port': '6881' } as Record<string, string> | null,
  networkMode: 'normal' as 'normal' | 'null-list',
  socket: null as any,
  intervals: [] as Array<() => void>,
  deviceXml:
    '<root><device><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></device></root>'
}))

vi.mock('electron', () => ({ app: { getLocale: () => 'zh-CN' } }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/mainProcessCopy', () => ({
  upnpFailureMessage: (locale: string, reason: string) => locale + ':' + reason
}))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: () => ({ bt: { upnpEnabled: true } }) }))
vi.mock('../utils/activeRpcConfig', () => ({
  getActiveRpcConfig: () => ({ isLocal: true }),
  activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800, protocol: 'http', path: '/jsonrpc', secret: '' })
}))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: async () => state.rpcOptions }))

const HUGE_CHUNK = Buffer.alloc(600 * 1024, 0x61)

vi.mock('dgram', () => ({
  default: {
    createSocket: () => {
      const handlers: Record<string, (arg?: any) => void> = {}
      const sock: any = {
        handlers,
        closeCalls: 0,
        on(event: string, cb: (arg?: any) => void) {
          handlers[event] = cb
          return sock
        },
        bind(cb: () => void) {
          cb()
          return sock
        },
        send() {},
        close() {
          sock.closeCalls += 1
        }
      }
      state.socket = sock
      return sock
    }
  }
}))

vi.mock('http', () => ({
  default: {
    get(_url: string, _options: any, callback: (res: any) => void) {
      const handlers: Record<string, (arg?: any) => void> = {}
      const req: any = {
        on(event: string, cb: (arg?: any) => void) {
          handlers[event] = cb
          return req
        },
        destroy() {}
      }
      const makeRes = (body: Buffer) => {
        const res: any = {
          statusCode: 200,
          on(event: string, cb: (arg?: any) => void) {
            if (event === 'data') queueMicrotask(() => cb(body))
            if (event === 'end') queueMicrotask(() => cb())
            return res
          }
        }
        return res
      }
      setTimeout(() => {
        if (state.getMode === 'timeout') return handlers.timeout?.()
        if (state.getMode === 'error') return handlers.error?.(new Error('connection refused'))
        callback(makeRes(state.getMode === 'huge' ? HUGE_CHUNK : Buffer.from(state.deviceXml)))
      }, 0)
      return req
    },
    request(_url: string, _options: any, callback: (res: any) => void) {
      const handlers: Record<string, (arg?: any) => void> = {}
      const req: any = {
        on(event: string, cb: (arg?: any) => void) {
          handlers[event] = cb
          return req
        },
        destroy() {},
        write() {},
        end() {
          const callIndex = state.soapCalls
          state.soapCalls += 1
          const plan = state.soapPlan[callIndex] ?? (state.soapCalls > 4 ? 'no-ip' : 'ok')
          setTimeout(() => {
            if (plan === 'timeout') return handlers.timeout?.()
            if (plan === 'error') return handlers.error?.(new Error('soap refused'))
            const html = (ip: string) => '<NewExternalIPAddress>' + ip + '</NewExternalIPAddress>'
            const body =
              plan === 'huge'
                ? HUGE_CHUNK
                : Buffer.from(plan === 'no-ip' ? '<ok/>' : html('203.0.113.9'))
            const res: any = {
              on(event: string, cb: (arg?: any) => void) {
                if (event === 'data') queueMicrotask(() => cb(body))
                if (event === 'end') queueMicrotask(() => cb())
                return res
              }
            }
            if (plan !== 'no-status') res.statusCode = 200
            if (plan === 'no-status') res.statusCode = undefined
            callback(res)
          }, 0)
        }
      }
      return req
    }
  }
}))

vi.mock('os', () => ({
  networkInterfaces: () =>
    state.networkMode === 'null-list'
      ? { eth0: null, lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] }
      : { eth0: [{ address: '192.168.1.20', family: 'IPv4', internal: false }] }
}))

const { UpnpService } = await import('./upnpService')

const LOCATION = 'http://192.168.1.1:5000/rootDesc.xml'

function feedGateway(location = LOCATION): void {
  state.socket.handlers.message?.(
    Buffer.from('HTTP/1.1 200 OK\r\nLOCATION: ' + location + '\r\n\r\n')
  )
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

type UpnpServiceInstance = InstanceType<typeof UpnpService>

let services: UpnpServiceInstance[] = []

function makeService(): UpnpServiceInstance {
  const service = new UpnpService()
  services.push(service)
  return service
}

beforeEach(() => {
  state.getMode = 'ok'
  state.soapPlan = []
  state.soapMode = 'ok'
  state.soapCalls = 0
  state.rpcOptions = { 'bt-listen-port': '6881', 'dht-listen-port': '6881' }
  state.networkMode = 'normal'
  state.socket = null
  state.intervals = []
  services = []
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((cb: any, ms?: number) => {
    state.intervals.push(cb)
    const handle = setIntervalReal(cb, ms)
    handle.unref?.()
    return handle
  }) as any)
})

const setIntervalReal = globalThis.setInterval

afterEach(() => {
  for (const service of services) service.stop()
  vi.restoreAllMocks()
})

describe('upnpService 补测：端口与外部 IP 的边界', () => {
  it('SSDP 先收到无效 Location 时忽略，收到有效响应后才结算', async () => {
    const service = makeService()
    const pending = service.mapNow()
    state.socket.handlers.message?.(Buffer.from('HTTP/1.1 200 OK\r\n\r\n'))
    feedGateway()
    const status = await pending

    expect(status.state).toBe('ok')
    expect(state.socket.closeCalls).toBe(1)
  })

  it('aria2 全局选项缺少端口键时回退默认 6881（空对象与 null）', async () => {
    state.rpcOptions = {}
    const first = makeService()
    const p1 = first.mapNow()
    feedGateway()
    expect((await p1).ports).toEqual([6881])

    state.rpcOptions = null
    const second = makeService()
    const p2 = second.mapNow()
    feedGateway()
    expect((await p2).ports).toEqual([6881])
  })

  it('端口值为空串时 Number 归零后回退默认 6881', async () => {
    state.rpcOptions = { 'bt-listen-port': '', 'dht-listen-port': '' }
    const service = makeService()
    const pending = service.mapNow()
    feedGateway()
    const status = await pending

    expect(status.state).toBe('ok')
    expect(status.ports).toEqual([6881])
  })

  it('SOAP 响应缺少 statusCode 时按 0 处理并判定映射失败', async () => {
    state.soapPlan = ['no-status', 'no-status', 'no-status', 'no-status']
    const service = makeService()
    const pending = service.mapNow()
    feedGateway()
    const status = await pending

    expect(status).toEqual({ state: 'unsupported', message: 'zh:rejected' })
  })

  it('GetExternalIPAddress 没有返回地址时映射仍成功且 externalIp 缺失', async () => {
    state.soapPlan = ['ok', 'ok', 'no-ip']
    const service = makeService()
    const pending = service.mapNow()
    feedGateway()
    const status = await pending

    expect(status.state).toBe('ok')
    expect(status.externalIp).toBeUndefined()
    expect(status.ports).toEqual([6881])
  })

  it('删除旧映射的 SOAP 请求失败时静默吞掉异常并清空记录', async () => {
    state.soapPlan = ['error']
    const service = makeService()
    ;(service as any).activeMappings = [
      { controlUrl: 'http://192.168.1.1:5000/ctl/IPConn', externalPort: 6999, protocol: 'TCP' }
    ]
    ;(service as any).deleteActiveMappings()
    await sleep(20)

    expect((service as any).activeMappings).toEqual([])
  })

  it('networkInterfaces 返回 null 地址列表时按空列表处理并报告无局域网地址', async () => {
    state.networkMode = 'null-list'
    const service = makeService()
    const pending = service.mapNow()
    feedGateway()
    const status = await pending

    expect(status).toEqual({ state: 'unsupported', message: 'zh:no-lan-address' })
  })
})
