import { EventEmitter } from 'node:events'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** RSS 订阅服务分支补测：非 Error 异常、去重键/日志标题回退、校验缺省与 http 端口。 */

const holder = vi.hoisted(() => ({
  requestMock: vi.fn((_options: unknown, _callback: (res: unknown) => void): EventEmitter => {
    throw new Error('no network in test')
  }),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn()
}))

vi.mock('https', () => ({ request: holder.requestMock }))
vi.mock('http', () => ({ request: holder.requestMock }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: holder.info, warn: holder.warn, error: holder.error, debug: vi.fn() })
}))
vi.mock('../utils/ipcSecurity', () => ({ registerSecureHandler: vi.fn() }))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: vi.fn() }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: vi.fn() }))

const { RssSubscriptionService } = await import('./rssSubscriptionService')
const { callAria2Rpc } = await import('../utils/aria2Rpc')
const { getSettingsFresh } = await import('../utils/settingsAccessor')

const mockedRpc = vi.mocked(callAria2Rpc)
const mockedSettings = vi.mocked(getSettingsFresh)

interface StoreLike {
  get: (key: string) => unknown
  set: (key: string, value: unknown) => void
}

function makeStore(initial: Record<string, unknown> = {}): StoreLike {
  const data: Record<string, unknown> = { ...initial }
  return {
    get: key => data[key],
    set: (key, value) => { data[key] = value }
  }
}

function makeService(initial: Record<string, unknown> = {}) {
  const store = makeStore(initial)
  const service = new RssSubscriptionService(store as never, { getMainWindow: () => null } as never)
  return { service, store }
}

function baseSub(overrides: Record<string, unknown> = {}) {
  return { id: 'sub-1', name: '测试订阅', url: 'https://example.com/feed', enabled: true, ...overrides } as never
}

function rssXml(items: Array<{ title: string; link?: string; guid?: string }>): string {
  const parts = ['<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>']
  for (const item of items) {
    parts.push('<item><title>' + item.title + '</title>')
    if (item.link !== undefined) parts.push('<link>' + item.link + '</link>')
    if (item.guid !== undefined) parts.push('<guid>' + item.guid + '</guid>')
    parts.push('</item>')
  }
  parts.push('</channel></rss>')
  return parts.join('')
}

function respondWith(body: string): void {
  holder.requestMock.mockImplementationOnce((_options: unknown, callback: (res: unknown) => void) => {
    const res = new EventEmitter() as EventEmitter & { statusCode?: number; headers: Record<string, string>; resume: () => void; destroy: () => void }
    res.statusCode = 200
    res.headers = {}
    res.resume = () => {}
    res.destroy = () => {}
    callback(res)
    queueMicrotask(() => {
      res.emit('data', Buffer.from(body, 'utf-8'))
      res.emit('end')
    })
    const req = new EventEmitter() as EventEmitter & { setTimeout: () => void; end: () => void; destroy: (err?: unknown) => void }
    req.setTimeout = () => {}
    req.end = () => {}
    req.destroy = (err?: unknown) => { queueMicrotask(() => req.emit('error', err ?? new Error('destroyed'))) }
    return req
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  holder.requestMock.mockReset()
  holder.requestMock.mockImplementation(() => { throw new Error('no network in test') })
  holder.warn.mockReset()
  mockedRpc.mockReset()
  mockedRpc.mockResolvedValue('gid-123')
  mockedSettings.mockReset()
  mockedSettings.mockReturnValue({ aria2: { host: '127.0.0.1', port: 6801, secret: 's' } } as never)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('RssSubscriptionService 分支补测：生命周期与异常类型', () => {
  it('shutdown 在从未 initialize 时是空操作', () => {
    const { service } = makeService()
    expect(() => service.shutdown()).not.toThrow()
    expect(service.getSubscriptions()).toEqual([])
  })

  it('store 没有订阅键与日志键时返回空数组', () => {
    const { service } = makeService()
    expect(service.getSubscriptions()).toEqual([])
    expect(service.getLogEntries()).toEqual([])
  })

  it('拉取源抛出非 Error 时转换成字符串并写回错误状态', async () => {
    const { service, store } = makeService({ rssSubscriptions: [baseSub()] })
    holder.requestMock.mockImplementationOnce(() => { throw 'plain-fetch-failure' })

    const result = await service.fetchNow('sub-1')

    expect(result.success).toBe(false)
    expect(result.error).toBe('plain-fetch-failure')
    expect((store.get('rssSubscriptions') as Array<{ lastError: string }>)[0].lastError).toBe('plain-fetch-failure')
  })

  it('RPC 拒绝非 Error 时日志 message 转成字符串且不影响其它条目', async () => {
    const { service, store } = makeService({ rssSubscriptions: [baseSub()] })
    respondWith(rssXml([{ title: 'A', link: 'https://example.com/a', guid: 'g-a' }]))
    mockedRpc.mockRejectedValueOnce('plain-rpc-failure')

    const result = await service.fetchNow('sub-1')

    expect(result.success).toBe(true)
    expect(result.added).toBe(0)
    const log = store.get('autoImportLog') as Array<{ status: string; message: string }>
    expect(log[0]).toMatchObject({ status: 'error', message: 'plain-rpc-failure' })
  })

  it('RPC 返回非字符串时用 String 归一为 gid', async () => {
    const { service, store } = makeService({ rssSubscriptions: [baseSub()] })
    respondWith(rssXml([{ title: 'A', link: 'https://example.com/a', guid: 'g-a' }]))
    mockedRpc.mockResolvedValueOnce(123 as never)

    const result = await service.fetchNow('sub-1')

    expect(result.success).toBe(true)
    expect(result.added).toBe(1)
    const log = store.get('autoImportLog') as Array<{ gid?: string }>
    expect(log[0].gid).toBe('123')
  })

  it('底层请求 error 为非 Error 时转换成字符串', async () => {
    const { service } = makeService({ rssSubscriptions: [baseSub()] })
    holder.requestMock.mockImplementationOnce(() => {
      const req = new EventEmitter() as EventEmitter & { setTimeout: () => void; end: () => void; destroy: () => void }
      req.setTimeout = () => {}
      req.end = () => {}
      req.destroy = () => {}
      queueMicrotask(() => req.emit('error', 'plain-request-error'))
      return req
    })

    const result = await service.fetchNow('sub-1')

    expect(result.success).toBe(false)
    expect(result.error).toBe('plain-request-error')
  })

  it('http 源使用 http 传输与默认 80 端口', async () => {
    const { service } = makeService({ rssSubscriptions: [baseSub({ url: 'http://example.com/feed' })] })
    respondWith(rssXml([{ title: 'A', link: 'https://example.com/a', guid: 'g-a' }]))

    const result = await service.fetchNow('sub-1')

    expect(result.success).toBe(true)
    const options = holder.requestMock.mock.calls[0][0] as { port: number; hostname: string }
    expect(options.port).toBe(80)
    expect(options.hostname).toBe('example.com')
  })
})

describe('RssSubscriptionService 分支补测：去重键与日志标题回退', () => {
  it('itemKey 依次回退 enclosureUrl、link，全空返回空串', () => {
    const { service } = makeService()
    const internals = service as unknown as { itemKey: (item: unknown) => string }
    expect(internals.itemKey({ guid: '', enclosureUrl: 'https://e/1', link: 'https://l/1' })).toBe('https://e/1')
    expect(internals.itemKey({ guid: '', enclosureUrl: '', link: 'https://l/1' })).toBe('https://l/1')
    expect(internals.itemKey({ guid: '', enclosureUrl: '', link: '' })).toBe('')
  })

  it('buildLogEntry 标题依次回退 link、enclosureUrl，全空使用 untitled 文案', () => {
    const { service } = makeService()
    const internals = service as unknown as { buildLogEntry: (sub: unknown, item: unknown, status: string) => { title: string } }
    expect(internals.buildLogEntry(baseSub(), { title: '', link: 'https://l/1', enclosureUrl: 'https://e/1' }, 'added').title).toBe('https://l/1')
    expect(internals.buildLogEntry(baseSub(), { title: '', link: '', enclosureUrl: 'https://e/1' }, 'added').title).toBe('https://e/1')
    expect(internals.buildLogEntry(baseSub(), { title: '', link: '', enclosureUrl: '' }, 'added').title).toBe('（无标题）')
  })
})

describe('RssSubscriptionService 分支补测：订阅校验缺省', () => {
  it('名称与 URL 非字符串时回退空串并拒绝', () => {
    const { service } = makeService()
    const validate = (service as unknown as { validateSubscription: (sub: unknown) => { ok: boolean; error?: string } }).validateSubscription.bind(service)
    const nameResult = validate({ name: 123, url: 'https://example.com/feed' })
    expect(nameResult.ok).toBe(false)
    expect(nameResult.error).toBeTruthy()
    const urlResult = validate({ name: ' ok ', url: 42 })
    expect(urlResult.ok).toBe(false)
    expect(urlResult.error).toBeTruthy()
  })

  it('intervalMinutes/maxPerFetch 未提供时保持 undefined，目录去空白后保留', () => {
    const { service } = makeService()
    const validate = (service as unknown as { validateSubscription: (sub: unknown) => { ok: boolean; subscription?: Record<string, unknown> } }).validateSubscription.bind(service)

    // path.isAbsolute 跨平台判定：Linux 上 'D:/downloads' 不是绝对路径，先按当前平台解析成真实绝对路径再测 trim
    const dir = path.resolve('D:/downloads')
    const result = validate({ name: ' 订阅 ', url: ' https://example.com/feed ', dir: ` ${dir} ` })

    expect(result.ok).toBe(true)
    expect(result.subscription).toMatchObject({
      name: '订阅',
      url: 'https://example.com/feed',
      dir,
      intervalMinutes: undefined,
      maxPerFetch: undefined
    })
  })

  it('相对目录被拒绝', () => {
    const { service } = makeService()
    const validate = (service as unknown as { validateSubscription: (sub: unknown) => { ok: boolean; error?: string } }).validateSubscription.bind(service)
    const result = validate({ name: 'ok', url: 'https://example.com/feed', dir: 'relative/dir' })
    expect(result.ok).toBe(false)
    expect(result.error).toBeTruthy()
  })
})
