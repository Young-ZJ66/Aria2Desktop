import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { AppSettings } from '@/shared/appSettings'

const st = vi.hoisted(() => {
  const defaultSettings = {
    language: 'zh-CN',
    theme: 'light',
    refreshInterval: 1000,
    autoConnect: true,
    aria2: { host: 'localhost', port: 6800, protocol: 'http', secret: '', path: '/jsonrpc', downloadDir: '' },
    download: { defaultDir: '', maxConcurrentDownloads: 5 },
    category: { autoClassify: true, categories: [{ id: 'default', dirname: 'Other', extensions: [] }] }
  } as unknown as AppSettings
  return { defaultSettings, state: { settings: defaultSettings } as { settings: AppSettings } }
})

vi.mock('@/services/settingsService', () => {
  const settingsService = {
    getSettings: () => st.state.settings,
    loadSettings: vi.fn(async () => {}),
    saveSettings: vi.fn(async () => {}),
    resetSettings: vi.fn(async () => {}),
    exportSettings: vi.fn(() => '{}'),
    importSettings: vi.fn(async () => {}),
    onSettingsChange: vi.fn(),
    removeListener: vi.fn()
  }
  return { settingsService, defaultSettings: st.defaultSettings, SettingsService: class {} }
})
vi.mock('@/composables/useMinimumLoading', () => ({
  withMinimumDuration: <T>(action: () => Promise<T>) => action()
}))

import { settingsService } from '@/services/settingsService'
import { useSettingsStore } from './settingsStore'
import { useAutoImportStore } from './autoImportStore'
import { useComponentStore } from './componentStore'
import { buildDailySeries, useDownloadHistoryStore } from './downloadHistoryStore'

const saveSettings = vi.mocked(settingsService.saveSettings)
const resetSettings = vi.mocked(settingsService.resetSettings)

beforeEach(() => {
  setActivePinia(createPinia())
  st.state.settings = st.defaultSettings
  saveSettings.mockReset()
  resetSettings.mockReset()
  saveSettings.mockImplementation(async (patch: Partial<AppSettings>) => {
    st.state.settings = { ...st.state.settings, ...patch } as AppSettings
  })
  resetSettings.mockImplementation(async () => { st.state.settings = st.defaultSettings })
  ;(globalThis as any).window = {
    matchMedia: vi.fn(() => ({
      matches: false,
      media: '(prefers-color-scheme: dark)',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false)
    }))
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete (globalThis as any).window
})

describe('coverage3: settingsStore error/fallback branches', () => {
  it('non-Error save rejection uses localized fallback message', async () => {
    saveSettings.mockRejectedValueOnce('boom' as any)
    const store = useSettingsStore()
    await expect(store.updateSetting('language', 'en-US')).rejects.toBe('boom')
    expect(store.error).toBe('保存设置失败')
  })

  it('updateGeneralSettings falls back to current theme when theme is nullish', async () => {
    const store = useSettingsStore()
    await store.updateGeneralSettings({ theme: null as any })
    const calls = saveSettings.mock.calls
    const patch = calls[calls.length - 1]?.[0] as Partial<AppSettings>
    expect(patch.theme).toBe('light')
  })

  it('non-Error reset rejection uses localized fallback message', async () => {
    resetSettings.mockRejectedValueOnce({ code: 1 } as any)
    const store = useSettingsStore()
    await expect(store.resetSettings()).rejects.toEqual({ code: 1 })
    expect(store.error).toBe('重置设置失败')
  })
})

describe('coverage3: autoImportStore missing error text branches', () => {
  let api: Record<string, ReturnType<typeof vi.fn>>

  beforeEach(() => {
    api = {
      rssSubsList: vi.fn(async () => ({ subscriptions: [] })),
      watchFoldersList: vi.fn(async () => ({ folders: [] })),
      autoImportLogList: vi.fn(async () => ({ entries: [] })),
      rssSubsSave: vi.fn(async () => ({ success: false })),
      rssSubsDelete: vi.fn(async () => ({ success: false })),
      rssSubsFetchNow: vi.fn(async () => ({ success: false, added: 0 })),
      watchFoldersSave: vi.fn(async () => ({ success: false })),
      watchFoldersDelete: vi.fn(async () => ({ success: false })),
      watchFoldersScanNow: vi.fn(async () => ({ success: false, imported: 0 }))
    }
    ;(globalThis as any).window = { electronAPI: api }
  })

  it('failures without error text normalize lastError to empty string', async () => {
    const store = useAutoImportStore()
    await store.saveSubscription({ id: 'r1' } as any)
    expect(store.lastError).toBe('')
    await store.deleteSubscription('r1')
    expect(store.lastError).toBe('')
    await store.fetchNow('r1')
    expect(store.lastError).toBe('')
    await store.saveFolder({ id: 'w1' } as any)
    expect(store.lastError).toBe('')
    await store.deleteFolder('w1')
    expect(store.lastError).toBe('')
    await store.scanNow('w1')
    expect(store.lastError).toBe('')
  })

  it('non-Error IPC failure is stringified', async () => {
    api.rssSubsList!.mockRejectedValueOnce('ipc broke')
    const store = useAutoImportStore()
    await store.loadAll()
    expect(store.lastError).toBe('ipc broke')
  })
})

describe('coverage3: componentStore optional result fields', () => {
  let api: Record<string, ReturnType<typeof vi.fn>>

  beforeEach(() => {
    api = {
      ytdlpCheck: vi.fn(async () => ({ available: true })),
      ffmpegCheck: vi.fn(async () => ({ available: true })),
      ytdlpInstall: vi.fn(async () => ({ success: false })),
      ffmpegInstall: vi.fn(async () => ({ success: false })),
      onYtdlpInstallProgress: vi.fn(() => () => {}),
      onFfmpegInstallProgress: vi.fn(() => () => {})
    }
    ;(globalThis as any).window = { electronAPI: api }
  })

  it('missing version/size/installable in check result fall back safely', async () => {
    const store = useComponentStore()
    await store.checkYtdlp()
    expect(store.ytdlp.version).toBe('')
    expect(store.ytdlp.approxSizeMB).toBeNull()
    expect(store.ytdlp.installable).toBe(false)
  })

  it('failed ytdlp install does not re-check and non-Error throw is stringified', async () => {
    const store = useComponentStore()
    await store.installYtdlp()
    expect(api.ytdlpCheck).not.toHaveBeenCalled()

    api.ytdlpInstall!.mockRejectedValueOnce('plain failure')
    const result = await store.installYtdlp()
    expect(result).toEqual({ success: false, error: 'plain failure' })
  })

  it('failed ffmpeg install does not re-check', async () => {
    const store = useComponentStore()
    await store.installFfmpeg()
    expect(api.ffmpegCheck).not.toHaveBeenCalled()
  })
})

describe('coverage3: download history load and rollover branches', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 3, 12, 0))
    setActivePinia(createPinia())
  })

  it('missing daily object in storage loads empty daily map', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => '{"totalBytes":5}',
      setItem: () => {},
      removeItem: () => {}
    })
    const store = useDownloadHistoryStore()
    expect(store.totalBytes).toBe(5)
    expect(store.todayBytes).toBe(0)
  })

  it('same-day rollover check does not reset today bytes', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    const store = useDownloadHistoryStore()
    store.record(7)
    vi.advanceTimersByTime(60_000)
    expect(store.todayBytes).toBe(7)
  })

  it('partial end date key fills month and day defaults', () => {
    const series = buildDailySeries({}, 2, '2026')
    expect(series).toHaveLength(2)
    expect(series[1]!.dateKey).toBe('2026-01-01')
  })
})
