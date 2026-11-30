import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'

const h = vi.hoisted(() => {
  const state = {
    exists: true,
    portMode: 'error' as 'connect' | 'error' | 'timeout',
    rpcMode: 'ok' as 'ok' | 'error' | 'rpcError',
    reloadResult: true,
    removeResult: false,
    relevant: {} as Record<string, string | undefined>,
    configValues: {} as Record<string, string | undefined>,
    statThrows: false,
    statMode: 0o644,
    chmodThrows: false,
    spawnThrows: '' as string,
    spawnRawError: undefined as unknown,
    childPid: 1000 as number | undefined,
    children: [] as any[],
    kills: [] as string[],
    spawnCalls: [] as any[],
    spawnSyncCalls: [] as any[],
    chmodCalls: [] as any[],
    logs: { debug: [] as any[], info: [] as any[], warn: [] as any[], error: [] as any[] },
    configManagers: [] as any[]
  }
  return { state }
})

const { state } = h

function makeChild(pid: number | undefined) {
  const child = new EventEmitter() as any
  child.pid = pid
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = vi.fn((signal: string) => {
    child.killed = true
    state.kills.push(signal)
    return true
  })
  child.exitWith = (code: number | null, signal: string | null = null) => {
    child.exitCode = code
    child.signalCode = signal
    child.emit('exit', code, signal)
  }
  return child
}

vi.mock('child_process', () => ({
  spawn: vi.fn((file: string, args: string[], options: unknown) => {
    state.spawnCalls.push({ file, args, options })
    if (state.spawnRawError !== undefined) throw state.spawnRawError
    if (state.spawnThrows) throw new Error(state.spawnThrows)
    const child = makeChild(state.childPid === undefined ? undefined : state.childPid + state.children.length)
    state.children.push(child)
    return child
  }),
  spawnSync: vi.fn((file: string, args: string[]) => {
    state.spawnSyncCalls.push({ file, args })
    return { status: 0 }
  })
}))

vi.mock('net', () => ({
  Socket: class FakeSocket {
    handlers: Record<string, (arg?: unknown) => void> = {}
    destroyed = false
    setTimeout() { return this }
    once(event: string, cb: (arg?: unknown) => void) { this.handlers[event] = cb; return this }
    on(event: string, cb: (arg?: unknown) => void) { this.handlers[event] = cb; return this }
    connect() {
      if (state.portMode === 'connect') this.handlers.connect?.()
      else if (state.portMode === 'timeout') this.handlers.timeout?.()
      else this.handlers.error?.(new Error('ECONNREFUSED'))
    }
    destroy() { this.destroyed = true }
  }
}))

vi.mock('fs', () => ({
  existsSync: vi.fn(() => state.exists),
  chmodSync: vi.fn((file: string, mode: number) => {
    if (state.chmodThrows) throw new Error('EPERM: operation not permitted')
    state.chmodCalls.push({ file, mode })
  }),
  statSync: vi.fn(() => {
    if (state.statThrows) throw new Error('ENOENT')
    return { mode: state.statMode, mtimeMs: 1000 }
  })
}))

vi.mock('electron', () => ({ app: { getPath: vi.fn(() => 'E:/downloads') } }))

vi.mock('../utils/resourceManager', () => ({
  ResourceManager: {
    getInstance: () => ({
      initializeResources: () => ({
        executablePath: 'E:/resources/aria2/aria2c.exe',
        configPath: 'E:/userData/aria2/aria2.conf'
      }),
      getSessionFilePath: () => 'E:\\userData\\aria2\\aria2.session',
      isAria2Available: () => true,
      getResourceInfo: () => ({ available: true })
    })
  }
}))

vi.mock('../utils/aria2ConfigManager', () => ({
  Aria2ConfigManager: class FakeConfigManager {
    getConfigValue = vi.fn((key: string) => state.configValues[key])
    setConfigValue = vi.fn()
    setMultipleConfigs = vi.fn()
    commentConfigValue = vi.fn()
    removeConfigKey = vi.fn(() => state.removeResult)
    flushSave = vi.fn()
    reload = vi.fn(() => state.reloadResult)
    getRelevantConfigs = vi.fn(() => state.relevant)
    getConfigFilePath = vi.fn(() => 'E:/userData/aria2/aria2.conf')
    constructor(public configPath?: string) {
      state.configManagers.push(this)
    }
  }
}))

vi.mock('../utils/aria2Rpc', () => {
  class Aria2RpcError extends Error {}
  return {
    Aria2RpcError,
    callAria2Rpc: vi.fn(async () => {
      if (state.rpcMode === 'error') throw new Error('rpc down')
      if (state.rpcMode === 'rpcError') throw new Aria2RpcError('Unauthorized')
      return { version: '1.37.0' }
    })
  }
})

vi.mock('../utils/logger', () => ({
  createLogger: () => ({
    debug: (...args: unknown[]) => { state.logs.debug.push(args) },
    info: (...args: unknown[]) => { state.logs.info.push(args) },
    warn: (...args: unknown[]) => { state.logs.warn.push(args) },
    error: (...args: unknown[]) => { state.logs.error.push(args) }
  })
}))

vi.mock('../utils/mainErrorCopy', () => ({
  mainError: (locale: string, key: string, params?: Record<string, unknown>) =>
    locale + ':' + key + (params ? '|' + JSON.stringify(params) : '')
}))

vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => 'zh' }))

type Manager = import('./Aria2ProcessManager').Aria2ProcessManager

async function loadManager(config: Record<string, unknown> = {}): Promise<Manager> {
  vi.resetModules()
  const mod = await import('./Aria2ProcessManager')
  return new mod.Aria2ProcessManager(config)
}

function latestChild(): any {
  return state.children[state.children.length - 1]
}

function logText(level: 'debug' | 'info' | 'warn' | 'error'): string {
  return state.logs[level].map((args: unknown[]) => args.map(String).join(' ')).join('\n')
}

function resetState(): void {
  state.exists = true
  state.portMode = 'error'
  state.rpcMode = 'ok'
  state.reloadResult = true
  state.removeResult = false
  state.relevant = {}
  state.configValues = {}
  state.statThrows = false
  state.statMode = 0o644
  state.chmodThrows = false
  state.spawnThrows = ''
  state.spawnRawError = undefined
  state.childPid = 1000
  state.children = []
  state.kills = []
  state.spawnCalls = []
  state.spawnSyncCalls = []
  state.chmodCalls = []
  state.configManagers = []
  state.logs = { debug: [], info: [], warn: [], error: [] }
}

beforeEach(() => {
  resetState()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Aria2ProcessManager 分支补测：会话路径与错误分类', () => {
  it('会话文件已是绝对期望值时两个键都跳过写盘', async () => {
    const manager = await loadManager()
    const session = 'E:/userData/aria2/aria2.session'
    state.configValues = { 'input-file': session, 'save-session': session }
    const internals = manager as unknown as { ensureDownloadDirectory: () => void }
    const configManager = state.configManagers[0]

    internals.ensureDownloadDirectory()

    expect(configManager.setConfigValue).not.toHaveBeenCalled()
  })

  it('会话文件值不一致且原值非空时写盘并记录原值', async () => {
    const manager = await loadManager()
    state.configValues = { 'input-file': 'C:/old/session', 'save-session': '' }
    const internals = manager as unknown as { ensureDownloadDirectory: () => void }
    const configManager = state.configManagers[0]

    internals.ensureDownloadDirectory()

    expect(configManager.setConfigValue).toHaveBeenCalledWith('input-file', 'E:/userData/aria2/aria2.session')
    expect(configManager.setConfigValue).toHaveBeenCalledWith('save-session', 'E:/userData/aria2/aria2.session')
    expect(logText('info')).toContain('原值: C:/old/session')
  })

  it('spawn 抛出非 Error 时仍走失败分支并返回 false', async () => {
    state.spawnRawError = 'plain-spawn-failure'
    const manager = await loadManager()

    const result = await manager.start()

    expect(result).toBe(false)
    expect(logText('error')).toContain('启动 Aria2 失败:')
  })

  it('stderr 只有空白时不写错误日志', async () => {
    state.portMode = 'connect'
    const manager = await loadManager()
    await manager.start()
    const child = latestChild()
    state.logs.error.length = 0

    child.stderr.emit('data', Buffer.from('   \n'))

    expect(logText('error')).not.toContain('[Aria2 stderr]')
  })

  it('进程 error 事件在 pid 存在时保留进程引用', async () => {
    state.portMode = 'connect'
    const manager = await loadManager()
    await manager.start()
    const child = latestChild()
    const internals = manager as unknown as { process: unknown }

    child.emit('error', new Error('late spawn error'))

    expect(internals.process).toBe(child)
    expect(logText('error')).toContain('Aria2 进程错误')
  })

  it('停止超时且 pid 未知时记录未知 PID 并返回 false', async () => {
    state.portMode = 'connect'
    state.childPid = undefined
    const manager = await loadManager()
    await manager.start()
    const child = latestChild()

    const stopping = manager.stop()
    await vi.advanceTimersByTimeAsync(8100)
    const result = await stopping

    expect(result).toBe(false)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(logText('error')).toContain('PID 未知')
  })

  it('mtime 变化但 reload 返回 false 时不更新缓存时间', async () => {
    const manager = await loadManager()
    state.reloadResult = false
    state.relevant = { dir: 'E:/downloads' }

    const config = manager.getConfig()

    expect(config.downloadDir).toBe('E:/downloads')
    expect(state.configManagers[0].reload).toHaveBeenCalled()
  })
})

describe('Aria2ProcessManager 分支补测：配置写回与单例', () => {
  it('布尔型 RPC 开关分别写入 true/false 字符串', async () => {
    const manager = await loadManager()
    const configManager = state.configManagers[0]

    manager.updateConfig({
      enableRpc: true,
      rpcAllowOriginAll: true,
      rpcListenAll: false,
      rpcSecure: false
    })

    expect(configManager.setMultipleConfigs).toHaveBeenCalledWith({
      'enable-rpc': 'true',
      'rpc-allow-origin-all': 'true',
      'rpc-listen-all': 'false',
      'rpc-secure': 'false'
    })
    expect(configManager.flushSave).toHaveBeenCalled()
  })

  it('全局选项值为布尔等非字符串数字时直接跳过', async () => {
    const manager = await loadManager()
    const configManager = state.configManagers[0]

    expect(() => manager.saveGlobalOptionsToConfig({ 'max-mmap-limit': true as never })).not.toThrow()

    expect(configManager.reload).not.toHaveBeenCalled()
    expect(configManager.setMultipleConfigs).not.toHaveBeenCalled()
  })

  it('单例已存在且传入配置时同步内存配置', async () => {
    vi.resetModules()
    const mod = await import('./Aria2ProcessManager')
    const first = mod.getAria2ProcessManager({ port: 6800 })
    const second = mod.getAria2ProcessManager({ port: 6801 })
    const third = mod.getAria2ProcessManager()

    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(second.getConfig().port).toBe(6801)
  })
})
