import { describe, expect, it, vi } from 'vitest'

/** webhookDispatchService 覆盖率补测：不透明重定向、非 Error 异常、缺失条目、密钥/载荷兜底。 */
const h = vi.hoisted(() => ({ state: { settings: {} as Record<string, unknown> } }))
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../utils/ipcSecurity', () => ({ registerSecureHandler: vi.fn() }))
vi.mock('../utils/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.state.settings }))
vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => 'zh' }))
vi.mock('../utils/mainErrorCopy', () => ({ mainError: (_l: string, key: string) => key }))

import { WebhookDispatchService } from './webhookDispatchService'
import type { WebhookQueueEntry } from '../../src/shared/webhookQueue'

function makeStore(initial: Record<string, unknown> = {}) {
  const data = { ...initial }
  return { get: (key: string) => data[key], set: (key: string, value: unknown) => { data[key] = value }, data }
}

function entry(overrides: Partial<WebhookQueueEntry> = {}): WebhookQueueEntry {
  return {
    id: 'e1', url: 'https://example.com/hook', method: 'POST', event: 'download.complete', gid: 'g1',
    attempts: 0, maxRetries: 3, baseDelaySeconds: 60, nextAttemptAt: 0, lastError: '', status: 'pending',
    createdAt: Date.now(), ...overrides
  }
}

const lookup = async () => ['93.184.216.34']

describe('WebhookDispatchService 覆盖补测', () => {
  it('不透明重定向（status=0）按 3xx 失败处理且不重试', async () => {
    const store = makeStore({ webhookQueue: [entry()] })
    const fetcher = vi.fn(async () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() }))
    const svc = new WebhookDispatchService(store as never, fetcher as never, () => null, lookup)
    await (svc as any).deliver('e1')
    const queue = store.data.webhookQueue as WebhookQueueEntry[]
    expect(queue[0].status).toBe('failed')
    expect(queue[0].lastError).toContain('3xx')
  })

  it('fetch 抛非 Error 值时 String(error) 记录失败信息', async () => {
    const store = makeStore({ webhookQueue: [entry()] })
    const fetcher = vi.fn(async () => { throw 'plain-string-failure' })
    const svc = new WebhookDispatchService(store as never, fetcher as never, () => null, lookup)
    await (svc as any).deliver('e1')
    const queue = store.data.webhookQueue as WebhookQueueEntry[]
    expect(queue[0].attempts).toBe(1)
    expect(queue[0].lastError).toBe('plain-string-failure')
    expect(queue[0].status).toBe('pending')
  })

  it('failEntry 遇到不存在的 id 静默返回', () => {
    const store = makeStore({ webhookQueue: [] })
    const svc = new WebhookDispatchService(store as never, vi.fn() as never, () => null, lookup)
    expect(() => (svc as any).failEntry('missing', 'x')).not.toThrow()
  })

  it('resolveSecret 对缺失 completionRules/actions/secret 返回空串', () => {
    const store = makeStore()
    const svc = new WebhookDispatchService(store as never, vi.fn() as never, () => null, lookup)
    h.state.settings = {}
    expect((svc as any).resolveSecret(entry())).toBe('')
    h.state.settings = { completionRules: [{ actions: undefined }, { actions: [{ type: 'webhook', url: 'https://example.com/hook', method: 'POST' }] }] }
    expect((svc as any).resolveSecret(entry())).toBe('')
  })

  it('reconstructPayload 对 error 事件生成 error 状态与空字段', () => {
    const store = makeStore()
    const svc = new WebhookDispatchService(store as never, vi.fn() as never, () => null, lookup)
    expect((svc as any).reconstructPayload(entry({ event: 'download.error', createdAt: 0 }))).toMatchObject({
      event: 'download.error', status: 'error', name: '', files: [], dir: ''
    })
  })
})
