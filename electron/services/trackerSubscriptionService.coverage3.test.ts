import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'

const h = vi.hoisted(() => ({
  plan: [] as Array<{ kind: 'success', body: string } | { kind: 'httpError', status: number } | { kind: 'requestError', raw: unknown } | { kind: 'responseError', raw: unknown }>,
  calls: [] as Array<{ options: any }>,
  parseTrackerText: vi.fn((text: string) => (text.includes('TRACKER') ? ['udp://tracker.example:80/announce'] : []))
}))

vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/ipcSecurity', () => ({ registerSecureHandler: vi.fn() }))
vi.mock('../utils/mainErrorCopy', () => ({
  mainError: (_locale: string, key: string, params?: Record<string, unknown>) =>
    params ? key + ':' + JSON.stringify(params) : key
}))
vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => 'zh' }))
vi.mock('../../src/shared/btTrackers', () => ({ parseTrackerText: h.parseTrackerText }))
vi.mock('https', () => ({
  request: (_options: any, callback: (res: any) => void) => {
    h.calls.push({ options: _options })
    const req = new EventEmitter() as any
    req.setTimeout = vi.fn()
    req.destroy = vi.fn()
    req.end = vi.fn(() => {
      const item = h.plan.shift() ?? { kind: 'success', body: 'TRACKER' }
      setImmediate(() => {
        if (item.kind === 'requestError') {
          req.emit('error', item.raw)
          return
        }
        const res = new EventEmitter() as any
        res.resume = vi.fn()
        if (item.kind === 'httpError') {
          res.statusCode = item.status
          res.headers = {}
          callback(res)
          return
        }
        if (item.kind === 'responseError') {
          res.statusCode = 200
          res.headers = {}
          callback(res)
          res.emit('error', item.raw)
          return
        }
        res.statusCode = 200
        res.headers = {}
        callback(res)
        res.emit('data', Buffer.from(item.body))
        res.emit('end')
      })
    })
    return req
  }
}))

const { TrackerSubscriptionService } = await import('./trackerSubscriptionService')

type State = Record<string, unknown>

function makeStore(initial: State = {}) {
  const data: State = { ...initial }
  return {
    get: (key: string) => data[key],
    set: (key: string, value: unknown) => { data[key] = value },
    dump: () => data
  }
}

function makeService(state: State = {}, applyTrackerList = vi.fn(() => ({ success: true }))) {
  const store = makeStore(state)
  const service = new TrackerSubscriptionService(
    store as never,
    { applyTrackerList } as never,
    { getMainWindow: () => null } as never
  )
  return { service, store, applyTrackerList }
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  h.plan = []
  h.calls = []
  h.parseTrackerText.mockClear()
})
afterEach(() => { vi.useRealTimers() })

describe('trackerSubscriptionService 补测：默认值与间隔回退', () => {
  it('存储为空时状态全部取默认值，未挂定时器时 shutdown 是空操作', () => {
    const { service } = makeService({})
    expect(service.getState()).toMatchObject({
      autoUpdate: true,
      lastUpdate: null,
      lastSource: '',
      lastCount: 0,
      syncIntervalHours: 24
    })
    expect(() => service.shutdown()).not.toThrow()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('同步间隔为 0 时按 24 小时排定定时器', async () => {
    const { service } = makeService({
      trackerSubscription: { autoUpdate: true, lastUpdate: new Date().toISOString(), syncIntervalHours: 0 }
    })
    service.initialize()
    await flush()
    expect(vi.getTimerCount()).toBe(1)
    expect(h.calls).toHaveLength(0)
    service.shutdown()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('trackerSubscriptionService 补测：来源校验与应用失败', () => {
  it('不传自定义来源时回退到存储里的来源', async () => {
    h.plan = [{ kind: 'success', body: 'TRACKER' }]
    const { service, applyTrackerList } = makeService({
      trackerSubscription: { autoUpdate: false, customSources: ['https://stored.example/list.txt'] }
    })

    const result = await service.update(true)

    expect(result.success).toBe(true)
    expect(h.calls[0].options.hostname).toBe('stored.example')
    expect(applyTrackerList).toHaveBeenCalledWith('udp://tracker.example:80/announce')
  })

  it('非字符串来源被忽略，合法来源仍会请求', async () => {
    h.plan = [{ kind: 'success', body: 'TRACKER' }]
    const { service } = makeService({ trackerSubscription: { autoUpdate: false } })

    const result = await service.update(true, [42 as never, 'https://good.example/a.txt'])

    expect(result.success).toBe(true)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].options.hostname).toBe('good.example')
  })

  it('写入配置失败且没有 error 时回退到写入失败文案', async () => {
    h.plan = [{ kind: 'success', body: 'TRACKER' }]
    const { service } = makeService({ trackerSubscription: { autoUpdate: false } }, vi.fn(() => ({ success: false, error: '' })))

    const result = await service.update(true, ['https://ok.example/a.txt'])

    expect(result.success).toBe(false)
    expect(result.error).toContain('tracker.writeFailed')
  })

  it('应用 tracker 时抛出非 Error，外层兜底把字符串作为错误', async () => {
    h.plan = [{ kind: 'success', body: 'TRACKER' }]
    const { service } = makeService({ trackerSubscription: { autoUpdate: false } }, vi.fn(() => { throw 'apply-raw-failure' }))

    const result = await service.update(true, ['https://ok.example/a.txt'])

    expect(result.success).toBe(false)
    expect(result.error).toBe('apply-raw-failure')
  })

  it('单个来源以非 Error 拒绝时记录字符串并继续下一个来源', async () => {
    h.plan = [{ kind: 'success', body: 'TRACKER' }]
    const { service } = makeService({ trackerSubscription: { autoUpdate: false } })
    const internals = service as unknown as { fetchText: (url: string) => Promise<string> }
    const original = internals.fetchText.bind(service)
    internals.fetchText = vi.fn((url: string) => (url.includes('broken') ? Promise.reject('source-raw-failure') : original(url)))

    const result = await service.update(true, ['https://broken.example/a.txt', 'https://ok.example/a.txt'])

    expect(result.success).toBe(true)
    expect(h.calls).toHaveLength(1)
  })
})

describe('trackerSubscriptionService 补测：网络错误包装', () => {
  it('响应流以非 Error 出错时被包装成 Error 文本', async () => {
    h.plan = [{ kind: 'responseError', raw: 'raw-response-error' }]
    const { service } = makeService({ trackerSubscription: { autoUpdate: false } })

    const result = await service.update(true, ['https://ok.example/a.txt'])

    expect(result.success).toBe(false)
    expect(result.error).toBe('raw-response-error')
  })

  it('请求本身以非 Error 出错时同样被包装', async () => {
    h.plan = [{ kind: 'requestError', raw: 'raw-request-error' }]
    const { service } = makeService({ trackerSubscription: { autoUpdate: false } })

    const result = await service.update(true, ['https://ok.example/a.txt'])

    expect(result.success).toBe(false)
    expect(result.error).toBe('raw-request-error')
  })
})
