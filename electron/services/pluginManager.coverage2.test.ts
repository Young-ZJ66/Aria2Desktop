import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * pluginManager 补测：种子插件边界、沙箱脱敏与定时器、worker 消息分支、
 * 市场安装参数缺省、本地来源复验失败路径与运行时字段。
 */

class FakeWorker {
  messages: Array<Record<string, unknown>> = []
  killed = false
  private listeners = new Map<string, Array<(...args: any[]) => void>>()

  postMessage(message: unknown): void {
    this.messages.push(message as Record<string, unknown>)
  }

  on(event: string, listener: (...args: any[]) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }

  kill(): boolean {
    this.killed = true
    return true
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }

  sentOfType(type: string): Array<Record<string, unknown>> {
    return this.messages.filter(item => item && item.type === type)
  }
}

const holder = vi.hoisted(() => ({
  userData: '',
  appPath: '',
  appGetAppPath: true,
  isPackaged: false,
  settings: {} as Record<string, unknown>,
  notifications: [] as Array<{ title?: string; body?: string }>,
  workers: [] as unknown[],
  utilityProcess: undefined as unknown,
  rpcCalls: [] as Array<{ method: string; params?: unknown[] }>,
  rpcImpl: null as null | ((options: { method: string }) => Promise<unknown>),
  logs: { info: [] as unknown[][], warn: [] as unknown[][], error: [] as unknown[][], debug: [] as unknown[][] }
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => holder.userData,
    get getAppPath() {
      return holder.appGetAppPath ? () => holder.appPath : undefined
    },
    get isPackaged() {
      return holder.isPackaged
    }
  },
  Notification: class {
    static isSupported(): boolean { return true }
    constructor(options: { title?: string; body?: string }) {
      holder.notifications.push(options)
    }
    show(): void { void 0 }
  },
  get utilityProcess() { return holder.utilityProcess }
}))

vi.mock('electron-store', () => ({
  default: class FakeStore {
    private data = new Map<string, unknown>()
    constructor(options?: { defaults?: Record<string, unknown> }) {
      for (const [key, value] of Object.entries(options?.defaults ?? {})) this.data.set(key, value)
    }
    get(key: string) { return this.data.get(key) }
    set(key: string, value: unknown) { this.data.set(key, value) }
  }
}))

vi.mock('../utils/aria2Rpc', () => ({
  callAria2Rpc: (options: { method: string; params?: unknown[] }) => {
    holder.rpcCalls.push(options)
    return holder.rpcImpl ? holder.rpcImpl(options) : Promise.resolve('rpc-ok')
  }
}))
vi.mock('../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ port: 6800, secret: 's' }) }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: () => holder.settings }))
vi.mock('../utils/logger', () => {
  const make = (level: 'info' | 'warn' | 'error' | 'debug') => (...args: unknown[]) => {
    holder.logs[level].push(args)
  }
  return { createLogger: () => ({ info: make('info'), warn: make('warn'), error: make('error'), debug: make('debug') }) }
})

// 单测里 __dirname 在 electron/services，真实的 pluginHost.js 产物不存在；
// 只把该探测路径替换为 true，其余 fs 行为保持真实。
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

import { PluginManager, registrySignaturePayload, verifyRegistryTrust } from './pluginManager'

type StoreLike = ConstructorParameters<typeof PluginManager>[0]

function makeStore(initial: Record<string, unknown> = {}): StoreLike {
  return new (class {
    private data = new Map<string, unknown>(Object.entries(initial))
    get(key: string) { return this.data.get(key) }
    set(key: string, value: unknown) { this.data.set(key, value) }
  })() as unknown as StoreLike
}

interface PluginOptions {
  dir?: string
  manifest?: Record<string, unknown>
  code?: string
}

function writePlugin(options: PluginOptions = {}): string {
  const dir = path.join(holder.userData, 'plugins', options.dir ?? 'demo')
  fs.mkdirSync(dir, { recursive: true })
  const manifest = options.manifest ?? {
    id: 'demo', name: 'Demo', version: '1.0.0', main: 'index.js', permissions: []
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
  if (options.code !== undefined) fs.writeFileSync(path.join(dir, 'index.js'), options.code, 'utf8')
  return dir
}

function managed(manager: PluginManager, id = 'demo'): Record<string, any> {
  const plugin = (manager as unknown as { plugins: Map<string, Record<string, any>> }).plugins.get(id)
  expect(plugin).toBeDefined()
  return plugin as Record<string, any>
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function logText(level: 'info' | 'warn' | 'error'): string {
  return holder.logs[level].map(args => args.map(item => String(item)).join(' ')).join('\n')
}

function bootWorker(manifest: Record<string, unknown>, code = 'module.exports = { onActivate() {} }'): { manager: PluginManager; worker: FakeWorker } {
  holder.utilityProcess = {
    fork: () => {
      const worker = new FakeWorker()
      holder.workers.push(worker)
      return worker
    }
  }
  writePlugin({ dir: String(manifest.id ?? 'worker'), manifest, code })
  const manager = new PluginManager(makeStore())
  manager.loadAll()
  const worker = holder.workers[holder.workers.length - 1] as FakeWorker
  expect(worker).toBeDefined()
  worker.emit('spawn')
  worker.emit('message', { type: 'loaded', ok: true })
  return { manager, worker }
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
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cov2-'))
  builtinRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cov2-builtin-'))
  holder.userData = userData
  holder.appPath = builtinRoot
  holder.appGetAppPath = true
  holder.isPackaged = false
  holder.settings = {}
  holder.notifications = []
  holder.workers = []
  holder.utilityProcess = undefined
  holder.rpcCalls = []
  holder.rpcImpl = null
  holder.logs = { info: [], warn: [], error: [], debug: [] }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  fs.rmSync(userData, { recursive: true, force: true })
  fs.rmSync(builtinRoot, { recursive: true, force: true })
})

describe('pluginManager 补测：种子插件与设置脱敏', () => {
  it('app.getAppPath 不可用时种子扫描直接跳过', () => {
    holder.appGetAppPath = false
    const manager = new PluginManager(makeStore())
    expect(manager.getPlugins()).toEqual([])
    expect(manager.getPluginDir()).toBe(path.join(userData, 'plugins'))
  })

  it('清理缺失的旧内置插件、跳过空 id 清单并保留已存在的目标目录', () => {
    const source = path.join(builtinRoot, 'plugins', 'builtin-one')
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, 'manifest.json'), '{}', 'utf8')
    const existing = path.join(builtinRoot, 'plugins', 'builtin-two')
    fs.mkdirSync(existing, { recursive: true })
    fs.writeFileSync(path.join(existing, 'manifest.json'), JSON.stringify({ id: 'builtin-two' }), 'utf8')
    fs.mkdirSync(path.join(userData, 'plugins', 'builtin-two'), { recursive: true })

    const store = makeStore({ seededBuiltinPlugins: ['com.aria2desktop.download-notifier'] })
    const manager = new PluginManager(store)
    expect(manager.getPlugins()).toEqual([])
    expect((store.get('seededBuiltinPlugins') as string[]).sort()).toEqual(['builtin-two'])
    expect(store.get('disabledPlugins')).toEqual([])
    expect(fs.existsSync(path.join(userData, 'plugins', 'builtin-two'))).toBe(true)
  })

  it('设置快照剔除密钥、非数组 tokens 归一为空数组且 notify 空参数不崩', () => {
    holder.settings = { download: { dir: 'D:/d' }, webConsole: { token: 'admin', tokens: 'bad' } }
    const manager = new PluginManager(makeStore())
    const ctx = (manager as any).createSandbox({ id: 'x', name: 'X', version: '1.0.0', permissions: ['settings:read', 'aria2:write', 'notify'] })
    expect(ctx.settings.get('download')).toEqual({ dir: 'D:/d' })
    ctx.notify.send(undefined, null)
    expect(holder.notifications[0]).toMatchObject({ title: '[X] ', body: '' })
    void ctx.aria2.addUri(['https://example.test/a.zip'])
    expect(holder.rpcCalls[0]?.params).toEqual([['https://example.test/a.zip'], {}])
  })

  it('无任何权限时沙箱 API 全部拒绝', async () => {
    const manager = new PluginManager(makeStore())
    const ctx = (manager as any).createSandbox({ id: 'x', name: 'X', version: '1.0.0' })
    await expect(ctx.aria2.getGlobalStat()).rejects.toThrow('Permission denied: aria2:read')
    expect(() => ctx.settings.get('download')).toThrow('Permission denied: settings:read')
    expect(() => ctx.notify.send('t', 'b')).toThrow('Permission denied: notify')
  })

  it('registrySignaturePayload 接受空注册表且 verifyRegistryTrust 忽略空公钥', () => {
    expect(registrySignaturePayload(undefined).toString('utf8')).toBe('{}')
    expect(verifyRegistryTrust({ signature: '' }, [''])).toBe(false)
  })
})

describe('pluginManager 补测：vm 沙箱边界', () => {
  it('插件可用 thenable.finally，module.exports 为空时回退 exports，notify 空参数归一', async () => {
    writePlugin({
      dir: 'vm-edge',
      manifest: { id: 'vm-edge', name: 'VM Edge', version: '1.0.0', permissions: ['aria2:read', 'notify'] },
      code: [
        'module.exports = null',
        'exports.onActivate = function () {',
        '  clearTimeout(undefined)',
        '  clearInterval(undefined)',
        '  notify.send(undefined, undefined)',
        '}'
      ].join('\n')
    })
    const manager = new PluginManager(makeStore())
    manager.loadAll()
    expect(holder.notifications.some(item => item.title === '[VM Edge] ' && item.body === '')).toBe(true)
    expect(manager.getPlugins()[0]?.status).toBe('running')
  })

  it('沙箱 thenable 的 finally 回调会被调用并保持链式 thenable', async () => {
    const manager = new PluginManager(makeStore())
    const ctx = (manager as any).createSandbox({ id: 'x', name: 'X', version: '1.0.0', permissions: ['aria2:read'] })
    const exported = (manager as any).executeInSandbox('module.exports = { api: aria2.getGlobalStat() }', ctx, 'x') as { api: Record<string, any> }
    expect(typeof exported.api.finally).toBe('function')
    let called = 0
    const chained = exported.api.finally(() => { called += 1 })
    expect(typeof chained.then).toBe('function')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(called).toBe(1)
  })

  it('shutdown 跳过没有 onDeactivate 的插件实例', () => {
    writePlugin({ dir: 'plain', manifest: { id: 'plain', name: 'Plain', version: '1.0.0' }, code: 'module.exports = {}' })
    const manager = new PluginManager(makeStore())
    manager.loadAll()
    expect(manager.getPlugins()).toHaveLength(1)
    expect(() => manager.shutdown()).not.toThrow()
    expect(manager.getPlugins()).toEqual([])
  })
})

describe('pluginManager 补测：worker 消息分支', () => {
  it('loaded ok:false 无错误文本时使用默认消息并停用 worker', () => {
    const { manager, worker } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    worker.emit('message', { type: 'loaded', ok: false })
    const plugin = managed(manager, 'w1')
    expect(plugin.status).toBe('error')
    expect(plugin.error).toBe('Plugin load failed')
  })

  it('未声明 notify 权限时丢弃通知；声明后空标题正文归一', () => {
    const first = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    first.worker.emit('message', { type: 'notify', title: 't', body: 'b' })
    expect(holder.notifications).toHaveLength(0)
    expect(logText('warn')).toContain('未声明 notify 权限')

    holder.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cov2-second-'))
    const second = bootWorker({ id: 'w2', name: 'W2', version: '1.0.0', permissions: ['notify'] })
    second.worker.emit('message', { type: 'notify', title: null, body: null })
    expect(holder.notifications[0]).toMatchObject({ title: '[W2] ', body: '' })
  })

  it('日志级别与 args 类型归一，activate-error/event-error 缺省文案', () => {
    const { manager, worker } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    worker.emit('message', { type: 'log', level: 'error', args: ['boom'] })
    worker.emit('message', { type: 'log', level: 'warn', args: 'not-array' })
    worker.emit('message', { type: 'log', level: 'info', args: ['info'] })
    worker.emit('message', { type: 'activate-error' })
    worker.emit('message', { type: 'event-error' })
    const plugin = managed(manager, 'w1')
    expect(plugin.error).toBe('Event handler failed')
    expect(logText('error')).toContain('boom')
    expect(logText('warn')).toContain('[Plugin:w1]')
  })

  it('worker API：缺权限、缺 args、非数组 args 与非 Error 异常', async () => {
    const noPerm = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    noPerm.worker.emit('message', { type: 'api', id: 11, method: 'aria2.getGlobalStat' })
    await flush()
    const denied = noPerm.worker.sentOfType('api-response').find(item => item.id === 11)
    expect(denied).toMatchObject({ ok: false, error: 'Permission denied: aria2:read' })
    noPerm.manager.shutdown()

    holder.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-cov2-api-'))
    const allowed = bootWorker({ id: 'w2', name: 'W2', version: '1.0.0', permissions: ['settings:read', 'aria2:read', 'aria2:write'] })
    holder.settings = { download: { dir: 'D:/downloads' } }
    allowed.worker.emit('message', { type: 'api', id: 21, method: 'settings.get' })
    allowed.worker.emit('message', { type: 'api', id: 22, method: 'aria2.getGlobalStat', args: 'not-array' })
    allowed.worker.emit('message', { type: 'api', id: 23, method: 'aria2.pause', args: ['g-pause'] })
    await flush()
    const responses = allowed.worker.sentOfType('api-response')
    expect(responses.find(item => item.id === 21)).toMatchObject({ ok: true })
    expect(holder.rpcCalls.some(call => call.method === 'aria2.getGlobalStat' && Array.isArray(call.params) && call.params.length === 0)).toBe(true)
    expect(holder.rpcCalls.some(call => call.method === 'aria2.pause' && JSON.stringify(call.params) === '["g-pause"]')).toBe(true)

    holder.rpcImpl = () => Promise.reject('plain-boom')
    allowed.worker.emit('message', { type: 'api', id: 24, method: 'aria2.pause', args: ['g2'] })
    await flush()
    const latest = allowed.worker.sentOfType('api-response').find(item => item.id === 24)
    expect(latest).toMatchObject({ ok: false, error: 'plain-boom' })
  })

  it('stopWorker kill=false 只发 deactivate；停止中的禁用插件退出标记为 disabled', () => {
    const { manager } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    const plugin = managed(manager, 'w1')
    const worker = plugin.worker as FakeWorker
    ;(manager as any).stopWorker(plugin, false)
    expect(worker.messages.some(item => item.type === 'deactivate')).toBe(true)
    expect(plugin.worker).toBeUndefined()
    plugin.enabled = false
    plugin.stopping = true
    ;(manager as any).handleWorkerExit('w1', plugin, 7)
    expect(plugin.status).toBe('disabled')
  })

  it('重启定时器触发前插件已被禁用则不再拉起 worker', () => {
    vi.useFakeTimers()
    const { manager } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    const plugin = managed(manager, 'w1')
    const before = holder.workers.length
    plugin.restarts = 0
    plugin.enabled = true
    ;(manager as any).handleWorkerExit('w1', plugin, 9)
    expect(plugin.restarts).toBe(1)
    plugin.enabled = false
    vi.advanceTimersByTime(1000)
    expect(holder.workers.length).toBe(before)
  })

  it('重启定时器触发时按 id 查找当前记录：旧记录已被移除/替换则不再拉起孤儿 worker', () => {
    vi.useFakeTimers()
    const { manager } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    const plugin = managed(manager, 'w1')
    const before = holder.workers.length
    plugin.restarts = 0
    plugin.enabled = true
    ;(manager as any).handleWorkerExit('w1', plugin, 9)
    expect(plugin.restarts).toBe(1)
    // 升级/重装路径（installFromRegistry）：stopWorker 后 plugins.delete(id)，旧记录仍是 enabled=true
    ;(manager as any).plugins.delete('w1')
    vi.advanceTimersByTime(1000)
    expect(holder.workers.length).toBe(before)
  })

  it('崩溃后禁用再启用：待触发的重启定时器不得杀掉新 worker 再拉起一个', () => {
    vi.useFakeTimers()
    const { manager, worker } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    const plugin = managed(manager, 'w1')
    worker.emit('exit', 1)
    expect(plugin.restarts).toBe(1)
    manager.disable('w1')
    expect(holder.workers).toHaveLength(1)
    manager.enable('w1')
    expect(holder.workers).toHaveLength(2)
    const fresh = plugin.worker as FakeWorker
    vi.advanceTimersByTime(1000)
    expect(holder.workers).toHaveLength(2)
    expect(plugin.worker).toBe(fresh)
  })

  it('独立进程路径重新启用后 enabled 置回 true：如实上报、崩溃照常重启、下载事件照常送达', () => {
    vi.useFakeTimers()
    const { manager } = bootWorker({ id: 'w1', name: 'W1', version: '1.0.0' })
    const plugin = managed(manager, 'w1')
    manager.disable('w1')
    manager.enable('w1')
    expect(plugin.enabled).toBe(true)
    expect(manager.getPlugins().find(item => item.manifest.id === 'w1')).toMatchObject({ enabled: true, status: 'running' })
    const fresh = plugin.worker as FakeWorker
    fresh.emit('spawn')
    fresh.emit('message', { type: 'loaded', ok: true })
    manager.emit('downloadComplete', { gid: 'g1', name: 'a.bin' })
    expect(fresh.sentOfType('event')).toHaveLength(1)
    fresh.emit('exit', 1)
    expect(plugin.restarts).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(holder.workers).toHaveLength(3)
  })
})

describe('pluginManager 补测：市场安装参数与运行时字段', () => {
  it('id/入口地址/校验和缺失时分别拒绝', async () => {
    const manager = new PluginManager(makeStore())
    expect((await manager.installFromRegistry({} as any, [], { developerMode: true })).error).toBe('INVALID_ID')
    expect((await manager.installFromRegistry({ id: 'ok-id', entryUrl: '' } as any, [], { developerMode: true })).error).toBe('INVALID_URL')
    expect((await manager.installFromRegistry({ id: 'ok-id', entryUrl: 'https://example.test/a.js' } as any, [], { developerMode: true })).error).toBe('MISSING_CHECKSUM')
  })

  it('开发者模式安装缺省 name/version/main/permissions 时归一', async () => {
    const body = Buffer.from('module.exports = { onActivate() {} }')
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(body)))
    const manager = new PluginManager(makeStore())
    const result = await manager.installFromRegistry({
      id: 'market-plugin',
      name: undefined as unknown as string,
      version: undefined as unknown as string,
      entryUrl: 'https://example.test/plugin.js',
      sha256: sha256(body),
      main: undefined,
      permissions: 'bad' as unknown as never
    }, [''], { developerMode: true })
    expect(result.success).toBe(true)
    expect(result.warning).toBe('UNSIGNED_DEVELOPER_MODE')
    const info = manager.getPlugins().find(item => item.manifest.id === 'market-plugin')
    expect(info?.manifest).toMatchObject({ name: 'market-plugin', version: '0.0.0', main: 'index.js', permissions: [] })
  })

  it('升级新增权限时把权限警告与扩展说明合并', async () => {
    holder.utilityProcess = { fork: () => { const worker = new FakeWorker(); holder.workers.push(worker); return worker } }
    const body = Buffer.from('module.exports = { onActivate() {} }')
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(body)))
    const manager = new PluginManager(makeStore())
    const first = await manager.installFromRegistry({
      id: 'market-plugin', name: 'Market', version: '1.0.0', entryUrl: 'https://example.test/p.js',
      sha256: sha256(body), permissions: ['notify']
    }, [], { developerMode: true })
    expect(first.success).toBe(true)
    expect(manager.enable('market-plugin')).toBe(true)

    const second = await manager.installFromRegistry({
      id: 'market-plugin', name: 'Market', version: '2.0.0', entryUrl: 'https://example.test/p.js',
      sha256: sha256(body), permissions: ['notify', 'aria2:write']
    }, [], { developerMode: true, upgrade: true })
    expect(second.success, JSON.stringify(second)).toBe(true)
    expect(second.warning).toContain('PERMISSIONS_EXPANDED:aria2:write')
  })

  it('升级时旧清单没有 permissions 也按空列表比较', async () => {
    writePlugin({ dir: 'legacy', manifest: { id: 'legacy', name: 'Legacy', version: '1.0.0', main: 'index.js' }, code: 'module.exports = {}' })
    const body = Buffer.from('module.exports = {}')
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(body)))
    const manager = new PluginManager(makeStore())
    manager.loadAll()
    expect(manager.getPlugins()).toHaveLength(1)
    const result = await manager.installFromRegistry({
      id: 'legacy', name: 'Legacy', version: '2.0.0', entryUrl: 'https://example.test/l.js',
      sha256: sha256(body), permissions: []
    }, [], { developerMode: true, upgrade: true })
    expect(result.success, JSON.stringify(result)).toBe(true)
  })

  it('安装后插件未注册时返回 plugin undefined', async () => {
    const body = Buffer.from('module.exports = {}')
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(body)))
    const manager = new PluginManager(makeStore())
    ;(manager as any).loadPlugin = () => undefined
    const result = await manager.installFromRegistry({
      id: 'ghost', name: 'Ghost', version: '1.0.0', entryUrl: 'https://example.test/g.js',
      sha256: sha256(body), permissions: []
    }, [], { developerMode: true })
    expect(result.success).toBe(true)
    expect(result.plugin).toBeUndefined()
  })

  it('新装未启用且存在 utilityProcess 时 runtime 为 none，启用后有 worker 时为 utilityProcess', async () => {
    holder.utilityProcess = { fork: () => { const worker = new FakeWorker(); holder.workers.push(worker); return worker } }
    const body = Buffer.from('module.exports = { onActivate() {} }')
    vi.stubGlobal('fetch', vi.fn(async () => responseFor(body)))
    const manager = new PluginManager(makeStore())
    const first = await manager.installFromRegistry({
      id: 'runtime-plugin', name: 'Runtime', version: '1.0.0', entryUrl: 'https://example.test/r.js',
      sha256: sha256(body), permissions: []
    }, [], { developerMode: true })
    expect(first.plugin?.runtime).toBe('none')
    expect(manager.enable('runtime-plugin')).toBe(true)
    managed(manager, 'runtime-plugin').enabled = true
    const second = await manager.installFromRegistry({
      id: 'runtime-plugin', name: 'Runtime', version: '2.0.0', entryUrl: 'https://example.test/r.js',
      sha256: sha256(body), permissions: []
    }, [], { developerMode: true, upgrade: true })
    expect(second.plugin?.runtime, JSON.stringify(second)).toBe('utilityProcess')
    expect(manager.getPlugins().every(item => item.runtime === 'utilityProcess')).toBe(true)
  })

  it('安装过程抛非 Error 时返回 INSTALL_FAILED', async () => {
    const entry = Object.defineProperty({}, 'id', { get() { throw 'plain-install-failure' } })
    const manager = new PluginManager(makeStore())
    const result = await manager.installFromRegistry(entry as any)
    expect(result).toEqual({ success: false, error: 'INSTALL_FAILED' })
  })
})

describe('pluginManager 补测：本地来源复验失败路径', () => {
  function trustSet(dirName: string, manifest: Record<string, unknown>, content?: string, market?: unknown): { manager: PluginManager; dir: string } {
    const dir = path.join(holder.userData, 'plugins', dirName)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
    if (content !== undefined) fs.writeFileSync(path.join(dir, 'index.js'), content, 'utf8')
    if (market !== undefined) fs.writeFileSync(path.join(dir, '.market.json'), JSON.stringify(market), 'utf8')
    holder.isPackaged = true
    return { manager: new PluginManager(makeStore()), dir }
  }

  it('.market.json 为 null 时拒绝', () => {
    const { manager, dir } = trustSet('t1', { id: 't1', name: 'T1', version: '1.0.0', main: 'index.js' }, 'x', null)
    expect((manager as any).verifyLocalPluginTrust(dir, { id: 't1', name: 'T1', version: '1.0.0', main: 'index.js' })).toEqual({ ok: false, reason: 'INVALID_MARKET_METADATA' })
  })

  it('缺少 sha256 时拒绝', () => {
    const { manager, dir } = trustSet('t2', { id: 't2', name: 'T2', version: '1.0.0', main: 'index.js' }, 'x', { id: 't2' })
    expect((manager as any).verifyLocalPluginTrust(dir, { id: 't2', name: 'T2', version: '1.0.0', main: 'index.js' })).toEqual({ ok: false, reason: 'MISSING_CHECKSUM' })
  })

  it('入口文件读不到时拒绝', () => {
    const { manager, dir } = trustSet('t3', { id: 't3', name: 'T3', version: '1.0.0', main: 'index.js' }, undefined, { id: 't3', sha256: 'a'.repeat(64) })
    expect((manager as any).verifyLocalPluginTrust(dir, { id: 't3', name: 'T3', version: '1.0.0', main: 'index.js' })).toEqual({ ok: false, reason: 'ENTRY_UNREADABLE' })
  })

  it('开发者模式缺省 main 时按 index.js 校验并放行', () => {
    const content = 'module.exports = {}'
    holder.settings = { pluginMarket: { developerMode: true } }
    const { manager, dir } = trustSet('t4', { id: 't4', name: 'T4', version: '1.0.0' }, content, { id: 't4', sha256: sha256(Buffer.from(content)) })
    expect((manager as any).verifyLocalPluginTrust(dir, { id: 't4', name: 'T4', version: '1.0.0' })).toEqual({ ok: true })
  })

  it('可信发布者列表的空公钥被忽略，签名无效时拒绝', () => {
    const content = 'module.exports = {}'
    holder.settings = { trustedPluginPublishers: ['', '   '] }
    const { manager, dir } = trustSet('t5', { id: 't5', name: 'T5', version: '1.0.0', main: 'index.js' }, content, {
      id: 't5', sha256: sha256(Buffer.from(content)), signature: 'not-a-signature'
    })
    expect((manager as any).verifyLocalPluginTrust(dir, { id: 't5', name: 'T5', version: '1.0.0', main: 'index.js' })).toEqual({ ok: false, reason: 'SIGNATURE_INVALID' })
  })
})
