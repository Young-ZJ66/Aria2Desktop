import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { h } = vi.hoisted(() => ({
  h: {
    rpc: vi.fn(),
    settings: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    /** 模拟的 userData 目录：重启类用例把它指向临时目录 */
    userData: ''
  }
}))

vi.mock('electron', () => ({
  app: { getPath: (name: string): string => (name === 'userData' ? h.userData : '') }
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: h.info, warn: h.warn, error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: h.rpc }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: h.settings }))
vi.mock('../utils/activeRpcConfig', () => ({
  activeRpcOptions: () => ({ host: '127.0.0.1', port: 6801, protocol: 'http', path: '/jsonrpc', secret: 'test-secret' })
}))

import { DownloadScheduler } from './downloadScheduler'

const RULE = {
  name: '夜间限速时段',
  days: [] as number[],
  startTime: '01:00',
  endTime: '02:00',
  downloadLimit: 0,
  uploadLimit: 0,
  enabled: true
}

function settingsWith(rules: unknown[], enabled = true) {
  return {
    aria2: { port: 6801, secret: 'test-secret' },
    downloadSchedule: { enabled, rules }
  } as never
}

function methodsCalled(): string[] {
  return h.rpc.mock.calls.map(call => String((call[0] as { method?: string }).method))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-05-20T03:00:00'))
  h.rpc.mockReset()
  h.rpc.mockResolvedValue({})
  h.settings.mockReset()
  h.info.mockReset()
  h.warn.mockReset()
  h.userData = ''
})

afterEach(() => {
  vi.useRealTimers()
  if (h.userData !== '') {
    fs.rmSync(h.userData, { recursive: true, force: true })
    h.userData = ''
  }
})

type TaskStatus = 'active' | 'waiting' | 'paused'

/**
 * 用内存任务表模拟 aria2 的暂停语义：pauseAll / unpauseAll / pause / tellWaiting 与真实引擎一致。
 * 真实引擎（项目自带 aria2c 1.37 实测）会把暂停的任务连同 pause=true 写进会话文件，重启后原样
 * 恢复为暂停——restartWith 用来模拟"应用退出后重启"。
 */
function makeEngine(initial: Record<string, TaskStatus>) {
  const tasks = new Map<string, TaskStatus>(Object.entries(initial))
  return {
    tasks,
    restartWith(restored: Record<string, TaskStatus>): void {
      tasks.clear()
      for (const [gid, status] of Object.entries(restored)) tasks.set(gid, status)
    },
    paused(): string[] {
      return [...tasks].filter(([, status]) => status === 'paused').map(([gid]) => gid).sort()
    },
    install(): void {
      h.rpc.mockImplementation(async (options: unknown) => {
        const method = String((options as { method?: string }).method)
        const params = (options as { params?: unknown[] }).params ?? []
        switch (method) {
          case 'aria2.tellWaiting':
            return [...tasks].filter(([, status]) => status !== 'active').map(([gid, status]) => ({ gid, status }))
          case 'aria2.pauseAll':
            for (const [gid, status] of tasks) if (status !== 'paused') tasks.set(gid, 'paused')
            return 'OK'
          case 'aria2.unpauseAll':
            for (const [gid, status] of tasks) if (status === 'paused') tasks.set(gid, 'waiting')
            return 'OK'
          case 'aria2.pause': {
            const gid = String(params[0])
            if (!tasks.has(gid)) throw new Error(`GID ${gid} is not found`)
            tasks.set(gid, 'paused')
            return gid
          }
          default:
            return {}
        }
      })
    }
  }
}

/** 读取落盘的"调度器暂停"记录 */
function readPersistedGids(): string[] {
  const file = path.join(h.userData, 'download-schedule-state.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as { schedulerPaused?: string[] }
  return [...(raw.schedulerPaused ?? [])].sort()
}

/** 走一遍"窗口结束"：t1/t2 在下载，u1 是用户手动暂停的 */
async function endWindow(scheduler: InstanceType<typeof DownloadScheduler>): Promise<void> {
  scheduler.check()
  await vi.advanceTimersByTimeAsync(0)
}

const IN_WINDOW = new Date('2026-05-20T01:30:00')

describe('DownloadScheduler 定时器与配置缺失', () => {
  it('start() 挂上一分钟间隔的定时器，到点复查并按新状态下发', async () => {
    h.settings.mockReturnValue(settingsWith([RULE]))
    const scheduler = new DownloadScheduler()
    scheduler.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(methodsCalled()).toContain('aria2.pauseAll')

    // 状态没翻转时，每分钟那次复查不应重复下发
    h.rpc.mockClear()
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(h.rpc).not.toHaveBeenCalled()

    // 时间进入窗口后，下一次复查（由 setInterval 触发）必须下发恢复
    vi.setSystemTime(IN_WINDOW)
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(methodsCalled()).toContain('aria2.unpauseAll')
    scheduler.stop()
  })

  it('设置里没有 downloadSchedule 时按未启用处理，一次 RPC 都不发', async () => {
    h.settings.mockReturnValue({ aria2: { port: 6801, secret: 'test-secret' } } as never)
    expect(() => new DownloadScheduler().check()).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.rpc).not.toHaveBeenCalled()
  })
})

describe('DownloadScheduler 下发失败的重试', () => {
  it('unpause-all 失败只记警告，下一轮检查仍会重试', async () => {
    vi.setSystemTime(IN_WINDOW)
    h.rpc.mockImplementation(async (options: unknown) => {
      if (String((options as { method?: string }).method) === 'aria2.unpauseAll') throw new Error('engine down')
      return {}
    })
    h.settings.mockReturnValue(settingsWith([RULE]))
    const scheduler = new DownloadScheduler()
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.warn).toHaveBeenCalledWith(
      '[DownloadScheduler] unpause-all 下发失败，将在一分钟后重试（引擎未运行？）:',
      expect.any(Error)
    )

    // 失败不写记忆：下一轮仍会重试同一条指令
    h.rpc.mockClear()
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(methodsCalled()).toContain('aria2.unpauseAll')
  })

  it('关闭调度后恢复任务失败只记警告，不抛给调用方', async () => {
    h.settings.mockReturnValue(settingsWith([RULE]))
    const scheduler = new DownloadScheduler()
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(methodsCalled()).toContain('aria2.pauseAll')

    h.rpc.mockImplementation(async (options: unknown) => {
      if (String((options as { method?: string }).method) === 'aria2.unpauseAll') throw new Error('engine down')
      return {}
    })
    h.settings.mockReturnValue(settingsWith([RULE], false))
    expect(() => scheduler.check()).not.toThrow()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.warn).toHaveBeenCalledWith(
      '[DownloadScheduler] 关闭调度后恢复任务失败（引擎未运行？）:',
      expect.any(Error)
    )
  })
})

describe('DownloadScheduler 重启后区分调度器暂停与用户手动暂停', () => {
  beforeEach(() => {
    h.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'download-schedule-'))
    h.settings.mockReturnValue(settingsWith([RULE]))
  })

  it('窗口结束时只把本调度器暂停的任务落盘，用户手动暂停的不在其中', async () => {
    const engine = makeEngine({ 't1': 'active', 't2': 'active', 'u1': 'paused' })
    engine.install()

    await endWindow(new DownloadScheduler(h.userData))

    expect(engine.paused()).toEqual(['t1', 't2', 'u1'])
    expect(readPersistedGids()).toEqual(['t1', 't2'])
  })

  it('时段外重启后进入时段：恢复调度器暂停的任务，用户手动暂停的保持暂停', async () => {
    const engine = makeEngine({ 't1': 'active', 't2': 'active', 'u1': 'paused' })
    engine.install()
    await endWindow(new DownloadScheduler(h.userData))

    // 应用退出后重启：aria2 把三类任务全部恢复为暂停；新调度实例的内存是空的
    engine.restartWith({ 't1': 'paused', 't2': 'paused', 'u1': 'paused' })
    const scheduler = new DownloadScheduler(h.userData)
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(methodsCalled()).toContain('aria2.pauseAll')

    vi.setSystemTime(IN_WINDOW)
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)

    expect(engine.paused()).toEqual(['u1'])
    expect(engine.tasks.get('t1')).toBe('waiting')
    expect(engine.tasks.get('t2')).toBe('waiting')
    // 被恢复的任务已不在"调度器暂停"记录里
    expect(readPersistedGids()).toEqual([])
  })

  it('应用运行期间引擎重启（reapply）后进入时段：同样只恢复调度器暂停的任务', async () => {
    const engine = makeEngine({ 't1': 'active', 't2': 'active', 'u1': 'paused' })
    engine.install()
    const scheduler = new DownloadScheduler(h.userData)
    await endWindow(scheduler)

    engine.restartWith({ 't1': 'paused', 't2': 'paused', 'u1': 'paused' })
    scheduler.reapply()
    await vi.advanceTimersByTimeAsync(0)

    vi.setSystemTime(IN_WINDOW)
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)

    expect(engine.paused()).toEqual(['u1'])
  })

  it('时段内启动应用：首次对齐的恢复全部不会放行用户手动暂停的任务', async () => {
    vi.setSystemTime(IN_WINDOW)
    const engine = makeEngine({ 't1': 'active', 'u1': 'paused' })
    engine.install()

    new DownloadScheduler(h.userData).check()
    await vi.advanceTimersByTimeAsync(0)

    expect(methodsCalled()).toContain('aria2.unpauseAll')
    expect(engine.paused()).toEqual(['u1'])
  })

  it('用户手动暂停的任务在暂停期间被删除：恢复时忽略，记录照常清空', async () => {
    const engine = makeEngine({ 't1': 'active', 'u1': 'paused' })
    engine.install()
    const scheduler = new DownloadScheduler(h.userData)
    await endWindow(scheduler)

    engine.tasks.delete('u1')
    vi.setSystemTime(IN_WINDOW)
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)

    expect(engine.paused()).toEqual([])
    expect(readPersistedGids()).toEqual([])
  })

  it('时段外重启后在引擎恢复之前关闭调度：也会恢复调度器暂停的任务', async () => {
    const engine = makeEngine({ 't1': 'active', 't2': 'active', 'u1': 'paused' })
    engine.install()
    await endWindow(new DownloadScheduler(h.userData))

    engine.restartWith({ 't1': 'paused', 't2': 'paused', 'u1': 'paused' })
    h.settings.mockReturnValue(settingsWith([RULE], false))
    new DownloadScheduler(h.userData).check()
    await vi.advanceTimersByTimeAsync(0)

    expect(methodsCalled()).toContain('aria2.unpauseAll')
    expect(engine.paused()).toEqual(['u1'])
    expect(readPersistedGids()).toEqual([])
  })

  it('窗口开始的 unpause-all 失败时不清空记录，下一分钟重试', async () => {
    const engine = makeEngine({ 't1': 'active', 't2': 'active' })
    engine.install()
    const scheduler = new DownloadScheduler(h.userData)
    await endWindow(scheduler)
    expect(readPersistedGids()).toEqual(['t1', 't2'])

    vi.setSystemTime(IN_WINDOW)
    const working = h.rpc.getMockImplementation()
    h.rpc.mockImplementation(async (options: unknown) => {
      if (String((options as { method?: string }).method) === 'aria2.unpauseAll') throw new Error('engine down')
      return {}
    })
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(readPersistedGids()).toEqual(['t1', 't2'])

    h.rpc.mockImplementation(working ?? (async () => ({})))
    scheduler.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.paused()).toEqual([])
    expect(readPersistedGids()).toEqual([])
  })

  it('调度记录文件损坏时按没有记录处理，对齐照常进行', async () => {
    fs.writeFileSync(path.join(h.userData, 'download-schedule-state.json'), '{not json', 'utf-8')
    const engine = makeEngine({ 't1': 'active' })
    engine.install()

    new DownloadScheduler(h.userData).check()
    await vi.advanceTimersByTimeAsync(0)

    expect(methodsCalled()).toContain('aria2.pauseAll')
    expect(engine.paused()).toEqual(['t1'])
    expect(readPersistedGids()).toEqual(['t1'])
  })
})
