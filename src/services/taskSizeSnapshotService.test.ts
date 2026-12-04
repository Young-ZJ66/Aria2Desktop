import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 任务大小快照的回归测试。
 *
 * 为什么重要：aria2 从会话文件恢复"暂停中的任务"时，在任务被恢复之前不会加载控制文件，
 * tellStatus 报的 totalLength / completedLength 都是 0（aria2c 1.37 实测）。界面直接展示
 * 这两个字段，于是应用每次重启后，所有暂停中的任务都显示成 0 B / 0%，像已下载的内容丢了。
 */

const storage = new Map<string, string>()
const setItem = vi.fn((key: string, value: string) => { storage.set(key, value) })

function installStorage(): void {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem,
    removeItem: (key: string) => { storage.delete(key) }
  })
}

type Service = typeof import('./taskSizeSnapshotService')['taskSizeSnapshotService']

async function loadService(): Promise<Service> {
  vi.resetModules()
  const module = await import('./taskSizeSnapshotService')
  return module.taskSizeSnapshotService
}

function pausedTask(gid: string, totalLength: string, completedLength: string) {
  return { gid, status: 'paused', totalLength, completedLength }
}

beforeEach(() => {
  storage.clear()
  setItem.mockClear()
  installStorage()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('hydrate', () => {
  it('从会话恢复的暂停任务（大小为 0）用上个会话的快照补回真实大小', async () => {
    const first = await loadService()
    first.hydrate([pausedTask('g1', '1048576', '409600')])
    first.flush()
    // 重启：新实例从 localStorage 恢复快照；引擎对恢复的暂停任务报 0
    const second = await loadService()
    const [task] = second.hydrate([pausedTask('g1', '0', '0')])
    expect(task.totalLength).toBe('1048576')
    expect(task.completedLength).toBe('409600')
  })

  it('没有任务需要补全时返回原数组引用', async () => {
    const service = await loadService()
    const tasks = [pausedTask('g1', '100', '10'), pausedTask('g2', '0', '0')]
    expect(service.hydrate(tasks)).toBe(tasks)
  })

  it('活动中的任务即使大小为 0 也不用快照补（引擎马上会报真实值）', async () => {
    const service = await loadService()
    service.hydrate([pausedTask('g1', '100', '40')])
    const active = { gid: 'g1', status: 'active', totalLength: '0', completedLength: '0' }
    const [task] = service.hydrate([active])
    expect(task).toBe(active)
  })

  it('没有快照的暂停任务保持原样（例如磁力任务拿到元数据前就被暂停）', async () => {
    const service = await loadService()
    const tasks = [pausedTask('g1', '0', '0')]
    expect(service.hydrate(tasks)).toBe(tasks)
  })

  it('任务恢复下载后以引擎报出的新值为准，并覆盖快照', async () => {
    const service = await loadService()
    service.hydrate([pausedTask('g1', '1000', '400')])
    service.hydrate([{ gid: 'g1', status: 'active', totalLength: '1000', completedLength: '800' }])
    expect(service.hydrate([pausedTask('g1', '0', '0')])[0].completedLength).toBe('800')
  })
})

describe('持久化', () => {
  it('大小没变时不重复写盘；变化后 300ms 合批写入', async () => {
    const service = await loadService()
    service.hydrate([pausedTask('g1', '100', '10')])
    vi.advanceTimersByTime(300)
    expect(setItem).toHaveBeenCalledTimes(1)
    service.hydrate([pausedTask('g1', '100', '10')])
    vi.advanceTimersByTime(300)
    expect(setItem).toHaveBeenCalledTimes(1)
    service.hydrate([pausedTask('g1', '100', '20')])
    expect(setItem).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(300)
    expect(setItem).toHaveBeenCalledTimes(2)
  })

  it('flush 立即落盘并取消未到期的合批定时器', async () => {
    const service = await loadService()
    service.hydrate([pausedTask('g1', '100', '10')])
    service.flush()
    expect(setItem).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(300)
    expect(setItem).toHaveBeenCalledTimes(1)
  })

  it('损坏的缓存按空表启动，不抛错', async () => {
    storage.set('taskSizeSnapshots', '{not json')
    const service = await loadService()
    const tasks = [pausedTask('g1', '0', '0')]
    expect(service.hydrate(tasks)).toBe(tasks)
  })

  it('localStorage 不可用时照常工作（只是没有快照）', async () => {
    vi.stubGlobal('localStorage', undefined)
    const service = await loadService()
    const tasks = [pausedTask('g1', '100', '10')]
    expect(service.hydrate(tasks)).toBe(tasks)
  })
})

describe('容量上限', () => {
  it('超过 5000 条时淘汰最久没见的记录', async () => {
    const service = await loadService()
    const base = Date.now()
    for (let i = 0; i < 5001; i++) {
      vi.setSystemTime(base + i)
      service.hydrate([pausedTask(`g${i}`, '100', '10')])
    }
    expect(service.size).toBe(5000)
    expect(service.hydrate([pausedTask('g0', '0', '0')])[0].totalLength).toBe('0')
    expect(service.hydrate([pausedTask('g5000', '0', '0')])[0].totalLength).toBe('100')
  })
})
