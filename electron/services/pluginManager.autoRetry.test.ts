import { describe, it, expect, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as vm from 'node:vm'

/**
 * auto-retry 插件（低7）：只重试可恢复的 aria2 错误码，且重试次数按 gid 计数。
 *
 * 插件真实运行在 utilityProcess 的 vm 上下文里，这里用同样的 vm 方式加载它，
 * 把 notify / aria2 换成测试桩，验证"决策"而不是"进程通信"。
 */

const PLUGIN_PATH = path.join(__dirname, '..', '..', 'plugins', 'auto-retry', 'index.js')
const PLUGIN_CODE = fs.readFileSync(PLUGIN_PATH, 'utf8')

interface StoppedTask {
  gid: string
  name?: string
  dir?: string
  errorCode?: number
  files?: { uris?: { uri?: string }[] }[]
}

interface PluginApi {
  onDownloadError: (task: { gid: string; name?: string }) => Promise<unknown> | undefined
  onDownloadComplete: (task: { gid: string }) => void
  onDeactivate: () => void
}

interface Harness {
  retries: { uris: string[]; options: Record<string, unknown> }[]
  notifications: string[]
  stopped: StoppedTask[]
  nextGid: string
  plugin: PluginApi
}

function makeHarness(): Harness {
  const harness = {
    retries: [] as Harness['retries'],
    notifications: [] as string[],
    stopped: [] as StoppedTask[],
    nextGid: 'g-next',
    plugin: undefined as unknown as PluginApi
  }
  const sandbox: Record<string, unknown> = {
    module: { exports: {} },
    exports: {},
    console: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    // 插件用 setTimeout 做重试延迟；测试里同步执行，避免真的等 2 秒
    setTimeout: (fn: () => void) => {
      fn()
      return 0
    },
    clearTimeout: () => undefined,
    notify: {
      send: (title: string, body: string) => {
        harness.notifications.push(title + '|' + body)
      }
    },
    aria2: {
      getStoppedTasks: async () => harness.stopped,
      addUri: async (uris: string[], options: Record<string, unknown>) => {
        harness.retries.push({ uris, options })
        return harness.nextGid
      }
    }
  }
  vm.createContext(sandbox)
  vm.runInContext(PLUGIN_CODE, sandbox)
  harness.plugin = (sandbox.module as { exports: PluginApi }).exports
  return harness
}

function task(gid: string, errorCode?: number, name = 'same.iso'): StoppedTask {
  return {
    gid,
    name,
    dir: 'D:/downloads',
    errorCode,
    files: [{ uris: [{ uri: 'http://example.com/a.iso' }] }]
  }
}

function lastNotification(harness: Harness): string {
  return harness.notifications[harness.notifications.length - 1] ?? ''
}

describe('auto-retry 插件（低7：errorCode 与 gid 计数）', () => {
  it('磁盘空间不足这类不可恢复错误不重试、不打扰用户', async () => {
    const harness = makeHarness()
    harness.stopped = [task('g1', 9)]

    await harness.plugin.onDownloadError({ gid: 'g1', name: 'same.iso' })

    expect(harness.retries).toHaveLength(0)
    expect(harness.notifications).toHaveLength(0)
  })

  it('网络错误会重试，计数跟着 addUri 返回的新 gid 走', async () => {
    const harness = makeHarness()
    harness.stopped = [task('g1', 6)]
    harness.nextGid = 'g2'

    await harness.plugin.onDownloadError({ gid: 'g1', name: 'same.iso' })

    expect(harness.retries).toHaveLength(1)
    expect(harness.retries[0].uris).toEqual(['http://example.com/a.iso'])
    expect(harness.retries[0].options).toEqual({ dir: 'D:/downloads' })
    expect(lastNotification(harness)).toContain('1/3')

    // 新 gid 失败：如果按任务名计数（旧实现）这里会从 1 重新开始，或同名任务互相干扰
    harness.stopped = [task('g2', 6)]
    harness.nextGid = 'g3'
    await harness.plugin.onDownloadError({ gid: 'g2', name: 'same.iso' })

    expect(harness.retries).toHaveLength(2)
    expect(lastNotification(harness)).toContain('2/3')
  })

  it('同名但不同 gid 的任务各自计数，互不消耗重试次数', async () => {
    const harness = makeHarness()
    harness.stopped = [task('a1', 6), task('b1', 6)]
    harness.nextGid = 'a2'

    await harness.plugin.onDownloadError({ gid: 'a1', name: 'same.iso' })
    harness.nextGid = 'b2'
    await harness.plugin.onDownloadError({ gid: 'b1', name: 'same.iso' })

    expect(harness.retries).toHaveLength(2)
    expect(harness.notifications[harness.notifications.length - 1]).toContain('1/3')
  })

  it('重试 3 次后放弃，并通知用户', async () => {
    const harness = makeHarness()
    for (let i = 0; i < 4; i++) {
      const gid = 'r' + i
      harness.stopped = [task(gid, 6)]
      harness.nextGid = 'r' + (i + 1)
      await harness.plugin.onDownloadError({ gid, name: 'same.iso' })
    }

    expect(harness.retries).toHaveLength(3)
    expect(lastNotification(harness)).toContain('failed after 3 retries')
  })

  it('完成事件会清掉计数，重新失败从 1 开始', async () => {
    const harness = makeHarness()
    harness.stopped = [task('g1', 6)]
    harness.nextGid = 'g2'
    await harness.plugin.onDownloadError({ gid: 'g1', name: 'same.iso' })

    harness.plugin.onDownloadComplete({ gid: 'g2' })

    harness.stopped = [task('g2', 6)]
    harness.nextGid = 'g3'
    await harness.plugin.onDownloadError({ gid: 'g2', name: 'same.iso' })

    expect(lastNotification(harness)).toContain('1/3')
  })
})
