import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { resolveNotificationTitle } from './notificationStore'

function stubStorage(): void {
  const data: Record<string, string> = {}
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value },
    removeItem: (key: string) => { delete data[key] }
  })
}

afterEach(() => { vi.unstubAllGlobals() })

describe('notificationStore coverage2：标题回退残缺输入', () => {
  it('files 的 uris 缺失或 uri 为空时继续尝试后续候选', () => {
    expect(resolveNotificationTitle({
      files: [{ path: '', uris: undefined }, { path: '', uris: [{ uri: undefined }, { uri: 'https://example.com/good.zip' }] }],
      gid: 'abcdef0123456789'
    }, p => 'unknown-' + p)).toBe('good.zip')
  })

  it('gid 缺失或为空时未知任务前缀用空串', () => {
    expect(resolveNotificationTitle({ gid: undefined } as never, p => 'unknown-' + p)).toBe('unknown-')
    expect(resolveNotificationTitle({ gid: '   ' }, p => 'unknown-' + p)).toBe('unknown-')
  })

  it('全部候选为空时返回未知任务', () => {
    expect(resolveNotificationTitle({ name: ' ', files: [], uris: [], gid: '' }, p => 'u:' + p)).toBe('u:')
  })
})

describe('notificationStore coverage2：存储异常不影响记录', () => {
  it('localStorage.setItem 抛错时 push 仍然成功', async () => {
    stubStorage()
    vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(() => { throw new Error('quota') })
    vi.resetModules()
    const { useNotificationStore } = await import('./notificationStore')
    setActivePinia(createPinia())
    const store = useNotificationStore()
    expect(() => store.push({ type: 'complete', gid: 'g1', name: 'a.zip' })).not.toThrow()
    expect(store.items).toHaveLength(1)
    vi.mocked(globalThis.localStorage.setItem).mockRestore()
  })
})
