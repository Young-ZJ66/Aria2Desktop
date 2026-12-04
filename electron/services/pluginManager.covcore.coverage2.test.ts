import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * pluginManager.coverage2 互补补测：桥接 API 缺项、可信发布者列表缺省、
 * 新装未启用且存在 utilityProcess 时的 runtime 计算。
 */

const holder = vi.hoisted(() => ({
  userData: '',
  appPath: '',
  isPackaged: false,
  settings: {} as Record<string, unknown>,
  utilityProcess: undefined as unknown
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => holder.userData,
    get getAppPath() { return () => holder.appPath },
    get isPackaged() { return holder.isPackaged }
  },
  Notification: class {
    static isSupported(): boolean { return true }
    constructor(_options: unknown) { void _options }
    show(): void { void 0 }
  },
  get utilityProcess() { return holder.utilityProcess }
}))

vi.mock('electron-store', () => ({
  default: class FakeStore {
    private data = new Map<string, unknown>()
    get(key: string) { return this.data.get(key) }
    set(key: string, value: unknown) { this.data.set(key, value) }
  }
}))

vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: () => Promise.resolve('ok') }))
vi.mock('../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ port: 6800, secret: 's' }) }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: () => holder.settings }))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: () => void 0, warn: () => void 0, error: () => void 0, debug: () => void 0 })
}))

// 单测里真实的 pluginHost.js 构建产物不存在；只把该探测路径替换为 true。
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const nodePath = await import('node:path')
  const actualExists = actual.existsSync as (target: string) => boolean
  return {
    ...actual,
    existsSync: (target: string) =>
      typeof target === 'string' && target.endsWith(nodePath.join('workers', 'pluginHost.js'))
        ? true
        : actualExists(target)
  }
})

import { PluginManager } from './pluginManager'

type StoreLike = ConstructorParameters<typeof PluginManager>[0]

function makeStore(initial: Record<string, unknown> = {}): StoreLike {
  return new (class {
    private data = new Map<string, unknown>(Object.entries(initial))
    get(key: string) { return this.data.get(key) }
    set(key: string, value: unknown) { this.data.set(key, value) }
  })() as unknown as StoreLike
}

const sha256 = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex')

function responseFor(buffer: Buffer): Record<string, unknown> {
  return {
    status: 200,
    ok: true,
    headers: { get: (name: string) => name.toLowerCase() === 'content-length' ? String(buffer.length) : null },
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.length)
  }
}

let userData: string
let builtinRoot: string

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-covcore-'))
  builtinRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-covcore-builtin-'))
  holder.userData = userData
  holder.appPath = builtinRoot
  holder.isPackaged = false
  holder.settings = {}
  holder.utilityProcess = undefined
})

afterEach(() => {
  vi.unstubAllGlobals()
  fs.rmSync(userData, { recursive: true, force: true })
  fs.rmSync(builtinRoot, { recursive: true, force: true })
})

describe('pluginManager 补测：桥接缺项与 runtime 缺省', () => {
  it('console/aria2 桥接方法缺失时跳过隔离包裹且不崩溃', () => {
    const manager = new PluginManager(makeStore())
    const ctx = (manager as any).createSandbox({ id: 'x', name: 'X', version: '1.0.0', permissions: ['aria2:read'] })
    delete ctx.console.log
    delete ctx.aria2.getGlobalStat
    const exported = (manager as any).executeInSandbox(
      'module.exports = { hasGetGlobalStat: typeof aria2.getGlobalStat }',
      ctx,
      'x'
    )
    expect(exported.hasGetGlobalStat).toBe('undefined')
  })

  it('可信发布者列表缺省时回落到内置公钥并拒绝无效签名', () => {
    const content = 'module.exports = {}'
    const dir = path.join(userData, 'plugins', 'sign-fallback')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'sign-fallback', name: 'S', version: '1.0.0', main: 'index.js' }), 'utf8')
    fs.writeFileSync(path.join(dir, 'index.js'), content, 'utf8')
    fs.writeFileSync(path.join(dir, '.market.json'), JSON.stringify({
      id: 'sign-fallback', sha256: sha256(Buffer.from(content)), signature: 'invalid-signature'
    }), 'utf8')
    holder.isPackaged = true
    holder.settings = {}

    const manager = new PluginManager(makeStore())
    const result = (manager as any).verifyLocalPluginTrust(dir, { id: 'sign-fallback', name: 'S', version: '1.0.0', main: 'index.js' })
    expect(result).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' })
  })

  it('存在 utilityProcess 但插件未启用时 getPlugins 的 runtime 为 none', async () => {
    holder.utilityProcess = { fork: () => { throw new Error('disabled plugin must not fork') } }
    const body = Buffer.from('module.exports = {}')
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(body)))
    const manager = new PluginManager(makeStore())
    const result = await manager.installFromRegistry({
      id: 'idle-plugin', name: 'Idle', version: '1.0.0', entryUrl: 'https://example.test/idle.js',
      sha256: sha256(body), permissions: []
    }, [], { developerMode: true })
    expect(result.success).toBe(true)
    const info = manager.getPlugins().find(item => item.manifest.id === 'idle-plugin')
    expect(info?.runtime).toBe('none')
  })

  it('shutdown 清理全部重启定时器（clearRestartTimer 调用点）', () => {
    const manager = new PluginManager(makeStore())
    const timer = setTimeout(() => {}, 100000)
    ;(manager as any).restartTimers.set('p1', timer)

    manager.shutdown()

    expect((manager as any).restartTimers.size).toBe(0)
    clearTimeout(timer)
  })
})
