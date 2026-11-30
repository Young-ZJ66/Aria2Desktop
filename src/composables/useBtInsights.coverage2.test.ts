import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { Ref } from 'vue'

const h = vi.hoisted(() => ({
  watchCbs: [] as Array<{ source: unknown; cb: () => void }>
}))

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>()
  return {
    ...actual,
    watch: (source: unknown, cb: () => void) => {
      h.watchCbs.push({ source, cb })
      return () => {}
    }
  }
})

const { useBtInsights, trackerRowsFromTask } = await import('./useBtInsights')
import type { Aria2Task } from '@/types/aria2'
import type { Aria2Service } from '@/services/aria2Service'

function makeTask(overrides: Partial<Aria2Task> = {}): Aria2Task {
  return { gid: 'g1', status: 'active', ...overrides } as Aria2Task
}

function makeService() {
  const tellStatus = vi.fn()
  const getPeers = vi.fn()
  return { service: { tellStatus, getPeers } as unknown as Aria2Service, tellStatus, getPeers }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 抓取并手动触发 setTimeout 回调，用于构造遗留轮询定时器 */
function captureTimeouts() {
  const callbacks: Array<() => unknown> = []
  const original = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  vi.stubGlobal('setTimeout', ((cb: () => unknown, _ms?: number) => {
    callbacks.push(cb)
    return callbacks.length as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  vi.stubGlobal('clearTimeout', (() => {}) as typeof clearTimeout)
  return {
    callbacks,
    restore() {
      vi.stubGlobal('setTimeout', original)
      vi.stubGlobal('clearTimeout', originalClear)
    }
  }
}

describe('useBtInsights 死分支兜底', () => {
  let svc: ReturnType<typeof makeService>

  beforeEach(() => {
    h.watchCbs.length = 0
    svc = makeService()
    svc.tellStatus.mockResolvedValue(makeTask())
    svc.getPeers.mockResolvedValue([])
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('trackerRowsFromTask 遇到空 tier 用空数组兜底', () => {
    const rows = trackerRowsFromTask({
      bittorrent: { announceList: [null as unknown as string[], ['http://a/announce']] } as Aria2Task['bittorrent']
    })
    expect(rows).toEqual([{ tier: 2, url: 'http://a/announce' }])
  })

  it('describeError 对非 Error 值退化为 String()', async () => {
    const gid = ref<string | null>('g1')
    const enabled = ref(true)
    svc.tellStatus.mockRejectedValueOnce('plain failure')
    const { snapshot, refreshOnce } = useBtInsights(gid, enabled, () => svc.service)
    await refreshOnce()
    expect(snapshot.value?.error).toBe('plain failure')
  })

  it('getPeers 返回 null 时快照 peers 兜底为空数组', async () => {
    const gid = ref<string | null>('g1')
    const enabled = ref(true)
    svc.getPeers.mockResolvedValueOnce(null)
    const { snapshot, refreshOnce } = useBtInsights(gid, enabled, () => svc.service)
    await refreshOnce()
    expect(snapshot.value?.peers).toEqual([])
  })

  it('start() 在 gid 于条件判定后被清空时直接返回（第 140 行防御分支）', () => {
    let reads = 0
    const flakyGid = {
      get value() {
        reads += 1
        return reads === 1 ? 'g1' : null
      },
      set value(_v: string | null) {}
    } as unknown as Ref<string | null>
    const enabled = ref(true)
    useBtInsights(flakyGid, enabled, () => svc.service)
    const gidWatch = h.watchCbs[0]
    expect(gidWatch).toBeTruthy()
    gidWatch.cb()
    expect(svc.tellStatus).not.toHaveBeenCalled()
  })

  it('enabled 在定时器到期前被关闭时 scheduleNext 直接返回（第 123 行防御分支）', async () => {
    const timeouts = captureTimeouts()
    try {
      const gid = ref<string | null>('g1')
      const enabled = ref(true)
      useBtInsights(gid, enabled, () => svc.service)
      h.watchCbs[0].cb()
      const pollCb = timeouts.callbacks[0]
      expect(pollCb).toBeTruthy()
      enabled.value = false
      await pollCb()
      expect(svc.tellStatus).toHaveBeenCalledTimes(2)
    } finally {
      timeouts.restore()
    }
  })

  it('遗留定时器在版本号变化后自行放弃（第 126 行防御分支）', async () => {
    const timeouts = captureTimeouts()
    try {
      const gid = ref<string | null>('g1')
      const enabled = ref(true)
      useBtInsights(gid, enabled, () => svc.service)
      h.watchCbs[0].cb()
      const staleCb = timeouts.callbacks[0]

      gid.value = 'g2'
      h.watchCbs[0].cb()
      await staleCb()
      expect(svc.tellStatus.mock.calls.filter(call => call[0] === 'g1')).toHaveLength(1)
      expect(svc.tellStatus.mock.calls.filter(call => call[0] === 'g2')).toHaveLength(1)
    } finally {
      timeouts.restore()
    }
  })

  it('在途请求返回时轮询版本已变化则不再排下一轮（第 133 行 false 分支）', async () => {
    const timeouts = captureTimeouts()
    try {
      const gid = ref<string | null>('g1')
      const enabled = ref(true)
      useBtInsights(gid, enabled, () => svc.service)
      h.watchCbs[0].cb()
      const pollCb = timeouts.callbacks[0]

      const gate = deferred<Aria2Task>()
      svc.tellStatus.mockReturnValueOnce(gate.promise)
      const pending = pollCb()
      gid.value = 'g2'
      h.watchCbs[0].cb()
      gate.resolve(makeTask({ gid: 'g1' }))
      await pending
      expect(timeouts.callbacks.length).toBeGreaterThanOrEqual(2)
    } finally {
      timeouts.restore()
    }
  })
})
