import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TRUSTED_PLUGIN_PUBLISHERS } from '@/shared/appSettings'

vi.hoisted(() => {
  const map = new Map<string, string>()
  ;(globalThis as any).localStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) }
  }
  ;(globalThis as any).window = {}
})

import { defaultSettings, normalizeTrustedPluginPublishers, SettingsService } from './settingsService'

function api(overrides: Record<string, unknown> = {}): Record<string, any> {
  const base: Record<string, any> = {
    getStoreValue: vi.fn(async () => undefined),
    setStoreValue: vi.fn(async () => undefined),
    writeLog: vi.fn(async () => undefined),
    ...overrides
  }
  vi.stubGlobal('window', { electronAPI: base })
  return base
}

async function makeService(): Promise<SettingsService> {
  const svc = new SettingsService()
  await svc.loadSettings()
  return svc
}

beforeEach(() => { api() })
afterEach(() => { vi.unstubAllGlobals() })

describe('settingsService coverage2：发布者清单与合并回退', () => {
  it('未传发布者清单时回退内置默认值', () => {
    expect(normalizeTrustedPluginPublishers(undefined)).toEqual([...DEFAULT_TRUSTED_PLUGIN_PUBLISHERS])
    expect(normalizeTrustedPluginPublishers([])).toEqual([...DEFAULT_TRUSTED_PLUGIN_PUBLISHERS])
  })

  it('保存 category 局部字段时分别沿用当前 autoClassify 与 categories', async () => {
    const svc = await makeService()
    ;(svc as any).settings = structuredClone(defaultSettings)
    await svc.saveSettings({ category: { categories: [{ id: 'video', dir: 'V', extensions: ['mp4'] }] } } as never)
    const category = svc.getSetting('category')!
    expect(category.autoClassify).toBe(defaultSettings.category!.autoClassify)
    await svc.saveSettings({ category: { autoClassify: false } } as never)
    expect((svc.getSetting('category') as any).categories.length).toBeGreaterThan(0)
  })

  it('resetSettings 在连接预设缺失时仍能保留本地密钥', async () => {
    const svc = await makeService()
    ;(svc as any).settings = { ...structuredClone(defaultSettings), connectionProfiles: undefined }
    await expect(svc.resetSettings()).resolves.toBeUndefined()
    expect(Array.isArray(svc.getSetting('connectionProfiles'))).toBe(true)
  })

  it('removeListener 对未注册监听器安全', async () => {
    const svc = await makeService()
    expect(() => svc.removeListener(() => {})).not.toThrow()
  })
})

describe('settingsService coverage2：导出脱敏边界', () => {
  it('webConsole 缺失时导出不抛错', async () => {
    const svc = await makeService()
    ;(svc as any).settings = { ...structuredClone(defaultSettings), webConsole: undefined }
    expect(() => svc.exportSettings()).not.toThrow()
  })

  it('webConsole.token 与 tokens[].token 为空时不脱敏', async () => {
    const svc = await makeService()
    ;(svc as any).settings = {
      ...structuredClone(defaultSettings),
      webConsole: { enabled: true, port: 1, token: '', allowedIps: [], tokens: [{ name: 'a', token: '' }] }
    }
    const exported = JSON.parse(svc.exportSettings())
    expect(exported.webConsole.token).toBe('')
    expect(exported.webConsole.tokens[0].token).toBe('')
  })
})

describe('settingsService coverage2：导入保留本机凭据', () => {
  it('导入普通 token 且本地 tokens 缺失时安全', async () => {
    const svc = await makeService()
    ;(svc as any).settings = { ...structuredClone(defaultSettings), webConsole: undefined }
    await svc.importSettings(JSON.stringify({
      webConsole: { token: 'real-token', tokens: [{ name: 'x', token: '***' }, { name: 'y', token: 'plain' }] }
    }))
    const wc = svc.getSetting('webConsole')!
    expect(wc.token).toBe('real-token')
    expect(wc.tokens).toEqual([{ name: 'x', token: '***' }, { name: 'y', token: 'plain' }])
  })

  it('导入 webConsole 不含 tokens 时跳过 token 映射', async () => {
    const svc = await makeService()
    ;(svc as any).settings = structuredClone(defaultSettings)
    await expect(svc.importSettings(JSON.stringify({ webConsole: { token: '***' } }))).resolves.toBeUndefined()
  })

  it('导入连接预设时本地清单缺失、配置无 secret 都用空串兜底', async () => {
    const svc = await makeService()
    ;(svc as any).settings = { ...structuredClone(defaultSettings), connectionProfiles: undefined }
    await svc.importSettings(JSON.stringify({
      connectionProfiles: [
        { id: 'p1', name: 'p1', config: { host: 'h', port: 1, protocol: 'http', path: '/jsonrpc' } },
        { id: 'p2', name: 'p2', config: { host: 'h2', port: 2, protocol: 'http', path: '/jsonrpc', secret: '***' } }
      ]
    }))
    expect(svc.getSetting('connectionProfiles')!.map(p => p.config.secret)).toEqual(['', ''])
  })
})

describe('settingsService coverage2：日志写入失败', () => {
  it('writeLog 拒绝时设置保存仍然成功', async () => {
    const failing = api({ writeLog: vi.fn(async () => { throw new Error('log-down') }) })
    const svc = await makeService()
    await expect(svc.saveSettings({ theme: 'dark' } as never)).resolves.toBeUndefined()
    expect(failing.writeLog).toHaveBeenCalled()
  })
})
