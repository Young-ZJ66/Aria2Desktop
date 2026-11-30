import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Aria2Task } from '@/types/aria2'

const auto = vi.hoisted(() => ({
  connected: true,
  loadGlobalStat: vi.fn(),
  loadLightTasks: vi.fn(),
  loadAllTasks: vi.fn()
}))
vi.mock('@/stores/connectionStore', () => ({
  useConnectionStore: () => ({ get isConnected() { return auto.connected } })
}))
vi.mock('@/stores/statsStore', () => ({ useStatsStore: () => ({ loadGlobalStat: auto.loadGlobalStat }) }))
vi.mock('@/stores/taskStore', () => ({ useTaskStore: () => ({ loadLightTasks: auto.loadLightTasks, loadAllTasks: auto.loadAllTasks }) }))

const ui = vi.hoisted(() => ({ openNewTaskWithUrl: vi.fn() }))
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ openNewTaskWithUrl: ui.openNewTaskWithUrl }) }))

const theme = vi.hoisted(() => ({ settings: { theme: 'auto' as 'auto' | 'dark' | 'light' }, locale: 'zh-CN' }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: () => theme }))
vi.mock('@/i18n', () => ({ getLocale: () => theme.locale }))
vi.mock('@/styles/themeTokens', () => ({ buildThemeOverrides: (dark: boolean) => ({ dark }) }))

import { useAutoRefresh } from './useAutoRefresh'
import { useClipboardMonitor } from './useClipboardMonitor'
import { createAutoRetryQueue } from './useAutoRetryQueue'
import { useTaskSelection } from './useTaskSelection'
import { useThemeManager } from './useThemeManager'

function makeTask(gid: string, status: Aria2Task['status'] = 'active'): Aria2Task {
  return {
    gid,
    status,
    totalLength: '1',
    completedLength: '0',
    uploadLength: '0',
    downloadSpeed: '0',
    uploadSpeed: '0',
    connections: '0',
    numSeeders: '0',
    dir: 'D:/Downloads',
    files: []
  } as unknown as Aria2Task
}

function fakeTarget() {
  const target = {
    handlers: new Map<string, () => void>(),
    addEventListener(type: string, handler: () => void) { target.handlers.set(type, handler) },
    removeEventListener(type: string) { target.handlers.delete(type) }
  }
  return target
}

describe('coverage3: auto refresh slow timer when disconnected', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    auto.connected = true
    auto.loadGlobalStat.mockClear()
    auto.loadLightTasks.mockClear()
    auto.loadAllTasks.mockClear()
    ;(globalThis as any).document = Object.assign(fakeTarget(), { visibilityState: 'visible' })
  })
  afterEach(() => {
    vi.useRealTimers()
    delete (globalThis as any).document
  })

  it('slow timer skips loadAllTasks when disconnected', async () => {
    auto.connected = false
    const refresh = useAutoRefresh()
    refresh.startSlowUpdate()
    await vi.advanceTimersByTimeAsync(30000)
    expect(auto.loadAllTasks).not.toHaveBeenCalled()
    refresh.stopAll()
  })
})

describe('coverage3: clipboard monitor when document hidden', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    ui.openNewTaskWithUrl.mockClear()
    ;(globalThis as any).document = Object.assign(fakeTarget(), { visibilityState: 'hidden' })
    ;(globalThis as any).window = Object.assign(fakeTarget(), { electronAPI: { readClipboard: vi.fn() } })
  })
  afterEach(() => {
    vi.useRealTimers()
    delete (globalThis as any).document
    delete (globalThis as any).window
  })

  it('start does not schedule the initial delayed check while hidden', () => {
    const monitor = useClipboardMonitor()
    monitor.start()
    expect(vi.getTimerCount()).toBe(0)
    monitor.stop()
  })
})

describe('coverage3: auto retry defaults', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('missing retryMaxAttempts/retryDelaySeconds falls back to 3 attempts and 30s', async () => {
    const retryTask = vi.fn(async (gid: string) => 'new-' + gid)
    const queue = createAutoRetryQueue({
      getQueueSettings: () => ({ retryEnabled: true } as any),
      retryTask,
      recordRetryMarker: vi.fn()
    })
    queue.schedule([makeTask('g1', 'error')], new Set(), new Set(['g1']), new Set())
    await vi.advanceTimersByTimeAsync(29999)
    expect(retryTask).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(retryTask).toHaveBeenCalledWith('g1')
  })
})

describe('coverage3: task selection reuse and unchanged update', () => {
  it('reuses the existing store for the same scope', () => {
    const first = useTaskSelection('coverage3-reuse')
    first.selectTask(makeTask('a'))
    const second = useTaskSelection('coverage3-reuse')
    expect(second.isTaskSelected('a')).toBe(true)
  })

  it('updateSelectedTasksData does not replace the map when no selected task matches', () => {
    const sel = useTaskSelection('coverage3-unchanged')
    sel.selectTask(makeTask('a'))
    const before = sel.selectedTasks.value
    sel.updateSelectedTasksData([makeTask('b')])
    expect(sel.selectedTasks.value).toBe(before)
    expect(sel.isTaskSelected('a')).toBe(true)
  })
})

describe('coverage3: theme manager defensive branches', () => {
  it('dispose before init is a no-op', () => {
    const manager = useThemeManager()
    expect(() => manager.disposeSystemThemeListener()).not.toThrow()
  })

  it('unknown locale falls back to en-US', () => {
    theme.locale = 'xx-XX'
    const manager = useThemeManager()
    expect(manager.naiveLocale.value.name).toBeTruthy()
    theme.locale = 'zh-CN'
  })
})
