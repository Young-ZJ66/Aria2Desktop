import { beforeEach, describe, it, expect, vi } from 'vitest'

const h = vi.hoisted(() => ({ execFileSync: vi.fn<(command: string, args: string[]) => string>() }))

vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
// 端口占用者识别用到的系统命令（netstat / ss / lsof / ps / PowerShell）在单测里一律打桩
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, execFileSync: h.execFileSync }
})
vi.mock('../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => 'zh' }))
vi.mock('../utils/mainErrorCopy', () => ({
  mainError: (locale: string, key: string, params?: Record<string, unknown>) =>
    (params ? locale + ':' + key + '|' + JSON.stringify(params) : locale + ':' + key)
}))

import {
  EngineShutdownService,
  findPortOccupant,
  forceKillProcessTree,
  isAria2ProcessName,
  isOwnAria2CommandLine,
  parseLsofPid,
  parseNetstatListeningPids,
  parseSsListeningPids,
  performRestartAndInstall,
  processNameFromCommandLine,
  waitForPortRelease,
  type EngineProcessManagerLike,
  type EngineShutdownResult
} from './engineShutdownService'

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function shutdownResult(overrides: Partial<EngineShutdownResult> = {}): EngineShutdownResult {
  return {
    success: true,
    forced: false,
    timedOut: false,
    processExited: true,
    portReleased: true,
    waitedMs: 1,
    ...overrides
  }
}

describe('EngineShutdownService.requestShutdownAndWait', () => {
  it('进程正常退出且端口释放：等待成功，不触发强杀', async () => {
    let running = true
    let portChecks = 0
    const stop = vi.fn(async () => {
      running = false
      return true
    })
    const manager: EngineProcessManagerLike = {
      isRunning: () => running,
      stop,
      getProcessInfo: () => ({ isRunning: running, pid: 1234 })
    }
    const forceKill = vi.fn()
    const service = new EngineShutdownService({
      getProcessManager: () => manager,
      getPort: () => 6800,
      isPortInUse: async () => {
        portChecks += 1
        return portChecks === 1
      },
      forceKill,
      pollIntervalMs: 10,
      sleep: async () => {},
      logger: silentLogger
    })

    const result = await service.requestShutdownAndWait(1000)

    expect(stop).toHaveBeenCalledTimes(1)
    expect(forceKill).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      success: true,
      forced: false,
      timedOut: false,
      processExited: true,
      portReleased: true
    })
  })

  it('进程一直不退出：超时后按 pid 强制结束进程树并报告 timedOut', async () => {
    const stop = vi.fn(() => new Promise<boolean>(() => {}))
    const manager: EngineProcessManagerLike = {
      isRunning: () => true,
      stop,
      getProcessInfo: () => ({ isRunning: true, pid: 4321 })
    }
    const forceKill = vi.fn()
    const service = new EngineShutdownService({
      getProcessManager: () => manager,
      getPort: () => 6800,
      isPortInUse: async () => true,
      forceKill,
      pollIntervalMs: 5,
      forceKillWaitMs: 10,
      logger: silentLogger
    })

    const result = await service.requestShutdownAndWait(25)

    expect(forceKill).toHaveBeenCalledTimes(1)
    expect(forceKill).toHaveBeenCalledWith(4321)
    expect(result).toMatchObject({
      success: false,
      forced: true,
      timedOut: true,
      processExited: false,
      portReleased: false
    })
  })
})

describe('performRestartAndInstall', () => {
  it('openPath 失败（安装程序启动失败）时重启下载引擎，并把可见错误返回给 UI', async () => {
    const order: string[] = []
    const saveSession = vi.fn(async () => {
      order.push('saveSession')
      return { success: true }
    })
    const requestShutdownAndWait = vi.fn(async () => {
      order.push('requestShutdownAndWait')
      return shutdownResult()
    })
    const restartAndInstall = vi.fn(async () => {
      order.push('restartAndInstall')
      return { success: false, error: '无法启动安装程序: openPath EACCES' }
    })
    const restartEngine = vi.fn(async () => {
      order.push('restartEngine')
      return { success: true }
    })

    const result = await performRestartAndInstall({
      saveSession,
      requestShutdownAndWait,
      restartAndInstall,
      restartEngine,
      logger: silentLogger
    })

    expect(order).toEqual(['saveSession', 'requestShutdownAndWait', 'restartAndInstall', 'restartEngine'])
    expect(requestShutdownAndWait).toHaveBeenCalledWith(8000)
    expect(restartEngine).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      success: false,
      error: '无法启动安装程序: openPath EACCES',
      engineRestart: { success: true }
    })
  })

  it('安装程序启动成功：不重启引擎', async () => {
    const restartEngine = vi.fn(async () => ({ success: true }))
    const result = await performRestartAndInstall({
      saveSession: async () => ({ success: true }),
      requestShutdownAndWait: async () => shutdownResult(),
      restartAndInstall: async () => ({ success: true }),
      restartEngine,
      logger: silentLogger
    })

    expect(restartEngine).not.toHaveBeenCalled()
    expect(result.success).toBe(true)
  })
  describe('强杀与端口等待的兜底', () => {
    it('没有注入 forceKill 时走默认的进程树强杀实现（类 Unix 用 SIGKILL）', async () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform')
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((() => true) as unknown as typeof process.kill)
      try {
        const manager: EngineProcessManagerLike = {
          isRunning: () => true,
          stop: () => new Promise<boolean>(() => {}),
          getProcessInfo: () => ({ isRunning: true, pid: 2468 })
        }
        const service = new EngineShutdownService({
          getProcessManager: () => manager,
          getPort: () => 6800,
          isPortInUse: async () => true,
          pollIntervalMs: 5,
          forceKillWaitMs: 5,
          sleep: async () => {},
          logger: silentLogger
        })
        const result = await service.requestShutdownAndWait(20)
        expect(result.forced).toBe(true)
        expect(killSpy).toHaveBeenCalledWith(2468, 'SIGKILL')
      } finally {
        killSpy.mockRestore()
        if (original) Object.defineProperty(process, 'platform', original)
      }
    })

    it('默认强杀实现忽略非法 pid，且自身抛错时只 warn', async () => {
      const killSpy = vi.spyOn(process, 'kill').mockImplementation((() => true) as unknown as typeof process.kill)
      try {
        forceKillProcessTree(0)
        forceKillProcessTree(-1)
        forceKillProcessTree(1.5)
        forceKillProcessTree(Number.NaN)
        expect(killSpy).not.toHaveBeenCalled()

        const warnSpy = vi.fn()
        killSpy.mockImplementation((() => { throw new Error('EPERM') }) as unknown as typeof process.kill)
        const original = Object.getOwnPropertyDescriptor(process, 'platform')
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
        try {
          expect(() => forceKillProcessTree(999)).not.toThrow()
          expect(warnSpy).not.toHaveBeenCalled() // 默认 logger 是模块级实例，这里只验证不冒泡
        } finally {
          if (original) Object.defineProperty(process, 'platform', original)
        }
      } finally {
        killSpy.mockRestore()
      }
    })

    it('强杀本身抛错时只记 error，不把异常抛给调用方', async () => {
      const manager: EngineProcessManagerLike = {
        isRunning: () => true,
        stop: () => new Promise<boolean>(() => {}),
        getProcessInfo: () => ({ isRunning: true, pid: 1357 })
      }
      const errorSpy = vi.fn()
      const service = new EngineShutdownService({
        getProcessManager: () => manager,
        getPort: () => null,
        forceKill: () => { throw new Error('taskkill EACCES') },
        pollIntervalMs: 5,
        forceKillWaitMs: 5,
        sleep: async () => {},
        logger: { ...silentLogger, error: errorSpy }
      })
      const result = await service.requestShutdownAndWait(20)
      expect(result.success).toBe(false)
      expect(errorSpy).toHaveBeenCalledWith('[EngineShutdownService] 强制结束 aria2 进程失败:', expect.any(Error))
    })

    it('拿不到 pid 时只告警，不做强杀', async () => {
      const warnSpy = vi.fn()
      const manager: EngineProcessManagerLike = { isRunning: () => true, stop: () => new Promise<boolean>(() => {}) }
      const service = new EngineShutdownService({
        getProcessManager: () => manager,
        getPort: () => null,
        pollIntervalMs: 5,
        forceKillWaitMs: 5,
        sleep: async () => {},
        logger: { ...silentLogger, warn: warnSpy }
      })
      const result = await service.requestShutdownAndWait(20)
      expect(result.forced).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith('[EngineShutdownService] aria2 未退出但拿不到 pid，无法强杀')
    })

    it('waitForPortRelease 在预算内始终被占用时返回 false', async () => {
      const released = await waitForPortRelease(6800, 20, async () => true, 5)
      expect(released).toBe(false)
    })

    it('waitForPortRelease 预算为 0 时首轮占用即放弃，不再睡一觉', async () => {
      // deadline == now：第一轮探测到仍被占用后立刻跳出循环，避免白等一个 interval
      let probes = 0
      const released = await waitForPortRelease(6800, 0, async () => {
        probes += 1
        return true
      }, 5)
      expect(released).toBe(false)
      expect(probes).toBe(1)
    })
  })

  describe('performRestartAndInstall 的失败分支', () => {
    it('保存会话失败与异常都只告警，继续走安装流程', async () => {
      const warnSpy = vi.fn()
      const result = await performRestartAndInstall({
        saveSession: async () => ({ success: false, error: 'rpc down' }),
        requestShutdownAndWait: async () => shutdownResult(),
        restartAndInstall: async () => ({ success: true }),
        restartEngine: async () => ({ success: true }),
        logger: { ...silentLogger, warn: warnSpy }
      })
      expect(result.success).toBe(true)
      expect(warnSpy).toHaveBeenCalledWith(
        '[UpdateInstall] 更新安装前保存 aria2 会话失败，未完成任务可能从恢复列表消失:',
        'rpc down'
      )

      const throwWarn = vi.fn()
      const second = await performRestartAndInstall({
        saveSession: async () => { throw new Error('session boom') },
        requestShutdownAndWait: async () => shutdownResult(),
        restartAndInstall: async () => ({ success: true }),
        restartEngine: async () => ({ success: true }),
        logger: { ...silentLogger, warn: throwWarn }
      })
      expect(second.success).toBe(true)
      expect(throwWarn).toHaveBeenCalledWith('[UpdateInstall] 更新安装前保存 aria2 会话异常，继续安装流程:', expect.any(Error))
    })

    it('引擎关闭超时或抛错都只告警，安装仍继续', async () => {
      const warnSpy = vi.fn()
      const timeoutResult = await performRestartAndInstall({
        saveSession: async () => ({ success: true }),
        requestShutdownAndWait: async () => shutdownResult({ success: false, timedOut: true }),
        restartAndInstall: async () => ({ success: true }),
        restartEngine: async () => ({ success: true }),
        logger: { ...silentLogger, warn: warnSpy }
      })
      expect(timeoutResult.success).toBe(true)
      expect(warnSpy).toHaveBeenCalledWith(
        '[UpdateInstall] aria2 未能在预算内完全退出，安装程序仍将继续启动:',
        expect.objectContaining({ success: false })
      )

      const throwWarn = vi.fn()
      const second = await performRestartAndInstall({
        saveSession: async () => ({ success: true }),
        requestShutdownAndWait: async () => { throw new Error('shutdown boom') },
        restartAndInstall: async () => ({ success: true }),
        restartEngine: async () => ({ success: true }),
        logger: { ...silentLogger, warn: throwWarn }
      })
      expect(second.success).toBe(true)
      expect(throwWarn).toHaveBeenCalledWith('[UpdateInstall] 等待 aria2 关闭时异常，继续安装流程:', expect.any(Error))
    })

    it('安装调用抛错时归一成失败结果，并回退到默认错误文案', async () => {
      const result = await performRestartAndInstall({
        saveSession: async () => ({ success: true }),
        requestShutdownAndWait: async () => shutdownResult(),
        restartAndInstall: async () => { throw new Error('openPath exploded') },
        restartEngine: async () => ({ success: true }),
        logger: silentLogger
      })
      expect(result.success).toBe(false)
      expect(result.error).toBe('openPath exploded')
      expect(result.engineRestart).toEqual({ success: true })
    })

    it('重启引擎失败或抛错都记 error，并把结果带回调用方', async () => {
      const errorSpy = vi.fn()
      const failed = await performRestartAndInstall({
        saveSession: async () => ({ success: true }),
        requestShutdownAndWait: async () => shutdownResult(),
        restartAndInstall: async () => ({ success: false, error: 'installer missing' }),
        restartEngine: async () => ({ success: false, error: 'engine gone' }),
        logger: { ...silentLogger, error: errorSpy }
      })
      expect(failed.success).toBe(false)
      expect(failed.engineRestart).toEqual({ success: false, error: 'engine gone' })
      expect(errorSpy).toHaveBeenCalledWith('[UpdateInstall] 安装失败后重启 aria2 引擎也失败:', 'engine gone')

      const throwError = vi.fn()
      const thrown = await performRestartAndInstall({
        saveSession: async () => ({ success: true }),
        requestShutdownAndWait: async () => shutdownResult(),
        restartAndInstall: async () => ({ success: false, error: 'installer missing' }),
        restartEngine: async () => { throw new Error('restart boom') },
        logger: { ...silentLogger, error: throwError }
      })
      expect(thrown.engineRestart).toEqual({ success: false, error: 'restart boom' })
      expect(throwError).toHaveBeenCalledWith('[UpdateInstall] 安装失败后重启 aria2 引擎异常:', expect.any(Error))
    })
  })
})

describe('进程已退出但端口仍被占用', () => {
  /** 我们的 aria2 已经不在运行（或本来就没启动） */
  function idleManager(): EngineProcessManagerLike {
    return { isRunning: () => false, stop: async () => true }
  }

  it('占用者是本应用启动的遗留 aria2：结束它并确认端口释放', async () => {
    let killed = false
    const forceKill = vi.fn(() => { killed = true })
    const service = new EngineShutdownService({
      getProcessManager: idleManager,
      getPort: () => 6800,
      isPortInUse: async () => !killed,
      forceKill,
      getPortOccupant: async () => ({
        pid: 4321,
        name: 'aria2c.exe',
        commandLine: '"C:\\Tools\\aria2c.exe" --conf-path=C:\\Users\\t\\AppData\\Roaming\\Aria2Desktop\\aria2.conf'
      }),
      isOwnAria2: () => true,
      pollIntervalMs: 1,
      forceKillWaitMs: 20,
      sleep: async () => {},
      logger: silentLogger
    })

    const result = await service.requestShutdownAndWait(10)

    expect(forceKill).toHaveBeenCalledTimes(1)
    expect(forceKill).toHaveBeenCalledWith(4321)
    expect(result).toMatchObject({ success: true, forced: true, processExited: true, portReleased: true })
  })

  it('占用者是别的程序：不动它，把身份带回供安装流程报错', async () => {
    const forceKill = vi.fn()
    const service = new EngineShutdownService({
      getProcessManager: idleManager,
      getPort: () => 6800,
      isPortInUse: async () => true,
      forceKill,
      getPortOccupant: async () => ({ pid: 555, name: 'node.exe', commandLine: 'node server.js' }),
      pollIntervalMs: 1,
      forceKillWaitMs: 1,
      sleep: async () => {},
      logger: silentLogger
    })

    const result = await service.requestShutdownAndWait(5)

    expect(forceKill).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, portReleased: false, portOccupant: 'non-aria2', port: 6800 })
  })

  it('占用者是 aria2 但不是本应用（命令行里的 conf-path 不在本 userData 下）启动的：同样不动它', async () => {
    const forceKill = vi.fn()
    const service = new EngineShutdownService({
      getProcessManager: idleManager,
      getPort: () => 6800,
      isPortInUse: async () => true,
      forceKill,
      getPortOccupant: async () => ({ pid: 777, name: 'aria2c', commandLine: 'aria2c --conf-path=/home/other/aria2.conf' }),
      isOwnAria2: (occupant) => isOwnAria2CommandLine(occupant.commandLine, '/home/me/.config/Aria2Desktop'),
      pollIntervalMs: 1,
      forceKillWaitMs: 1,
      sleep: async () => {},
      logger: silentLogger
    })

    const result = await service.requestShutdownAndWait(5)

    expect(forceKill).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, portReleased: false, portOccupant: 'other-aria2' })
  })

  it('识别不出占用进程：按 unknown 上报，不强杀', async () => {
    const forceKill = vi.fn()
    const service = new EngineShutdownService({
      getProcessManager: idleManager,
      getPort: () => 6800,
      isPortInUse: async () => true,
      forceKill,
      getPortOccupant: async () => null,
      pollIntervalMs: 1,
      forceKillWaitMs: 1,
      sleep: async () => {},
      logger: silentLogger
    })

    const result = await service.requestShutdownAndWait(5)

    expect(forceKill).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, portReleased: false, portOccupant: 'unknown' })
  })
})

describe('performRestartAndInstall：端口仍被占用时中止安装', () => {
  it('端口未释放时不启动安装程序，重启引擎并返回明确原因', async () => {
    const restartAndInstall = vi.fn(async () => ({ success: true }))
    const restartEngine = vi.fn(async () => ({ success: true }))

    const result = await performRestartAndInstall({
      saveSession: async () => ({ success: true }),
      requestShutdownAndWait: async () => shutdownResult({
        success: false, timedOut: true, processExited: true, portReleased: false, portOccupant: 'other-aria2', port: 6800
      }),
      restartAndInstall,
      restartEngine,
      logger: silentLogger
    })

    expect(restartAndInstall).not.toHaveBeenCalled()
    expect(restartEngine).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ success: false, error: 'zh:engine.portOccupiedOtherAria2|{"port":6800}' })
  })

  it('本应用的遗留 aria2 已结束但端口仍未释放：提示手动结束残留进程', async () => {
    const result = await performRestartAndInstall({
      saveSession: async () => ({ success: true }),
      requestShutdownAndWait: async () => shutdownResult({
        success: false, timedOut: true, processExited: true, portReleased: false, portOccupant: 'own-aria2', port: 6800
      }),
      restartAndInstall: async () => ({ success: true }),
      restartEngine: async () => ({ success: true }),
      logger: silentLogger
    })

    expect(result).toMatchObject({ success: false, error: 'zh:engine.leftoverNotExited|{"port":6800}' })
  })

  it('端口已释放、只是进程状态未确认：保持原行为继续安装', async () => {
    const restartAndInstall = vi.fn(async () => ({ success: true }))

    const result = await performRestartAndInstall({
      saveSession: async () => ({ success: true }),
      requestShutdownAndWait: async () => shutdownResult({ success: false, timedOut: true, processExited: false, portReleased: true }),
      restartAndInstall,
      restartEngine: async () => ({ success: true }),
      logger: silentLogger
    })

    expect(restartAndInstall).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
  })
})

describe('端口占用者识别的平台实现', () => {
  const REAL_PLATFORM = process.platform

  async function withPlatformAsync<T>(value: string, run: () => Promise<T>): Promise<T> {
    Object.defineProperty(process, 'platform', { value, configurable: true })
    try {
      return await run()
    } finally {
      Object.defineProperty(process, 'platform', { value: REAL_PLATFORM, configurable: true })
    }
  }

  beforeEach(() => {
    h.execFileSync.mockReset()
  })

  it('解析 netstat -ano 的 LISTENING 行：IPv4/IPv6 两个地址属于同一 pid 时只算一个', () => {
    const output = [
      '',
      'Active Connections',
      '',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1001',
      '  TCP    127.0.0.1:6800         0.0.0.0:0              LISTENING       4321',
      '  TCP    [::1]:6800             [::]:0                 LISTENING       4321',
      '  TCP    127.0.0.1:16800        0.0.0.0:0              LISTENING       1002',
      ''
    ].join('\r\n')
    expect(parseNetstatListeningPids(output, 6800)).toEqual([4321])
    expect(parseNetstatListeningPids(output, 6801)).toEqual([])
  })

  it('解析 ss -ltnp 的 users 字段；看不到 pid（其它用户的进程）时不算识别到', () => {
    const output = [
      'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'LISTEN 0      128        127.0.0.1:6800      0.0.0.0:*     users:(("aria2c",pid=4321,fd=7))',
      'LISTEN 0      5              *:8080             *:*           users:(("other",pid=555,fd=3))',
      'LISTEN 0      128       [::ffff:127.0.0.1]:6800 *:*           users:(("aria2c",pid=4321,fd=8))',
      'LISTEN 0      128            [::]:9999          [::]:*        '
    ].join('\n')
    expect(parseSsListeningPids(output, 6800)).toEqual([4321])
    expect(parseSsListeningPids(output, 9999)).toEqual([])
  })

  it('解析 lsof -F p 的 p<pid> 行', () => {
    expect(parseLsofPid('p4321\nfcwd\nn/private\np4321\n')).toEqual([4321])
    expect(parseLsofPid('')).toEqual([])
  })

  it('aria2 进程名、命令行文件名与归属判断', async () => {
    expect(isAria2ProcessName('aria2c.exe')).toBe(true)
    expect(isAria2ProcessName('/usr/bin/aria2c')).toBe(true)
    expect(isAria2ProcessName('aria2c-wrapper.sh')).toBe(false)
    expect(processNameFromCommandLine('"C:\\Tools\\aria2c.exe" --conf-path=x.conf')).toBe('aria2c.exe')

    const own = 'aria2c --conf-path=/home/me/.config/Aria2Desktop/aria2.conf'
    const userData = '/home/me/.config/Aria2Desktop'
    expect(isOwnAria2CommandLine(own, userData)).toBe(true)
    // 仅前缀相同（Aria2Desktop vs Aria2Desk）不算同一个目录
    expect(isOwnAria2CommandLine(own, '/home/me/.config/Aria2Desk')).toBe(false)
    expect(isOwnAria2CommandLine('aria2c --conf-path=/home/other/.config/Aria2Desktop/aria2.conf', userData)).toBe(false)
    expect(isOwnAria2CommandLine('', userData)).toBe(false)

    // Windows：大小写与分隔符不敏感
    await withPlatformAsync('win32', async () => {
      expect(isOwnAria2CommandLine(
        'c:\\tools\\aria2c.exe --conf-path=c:\\users\\t\\appdata\\roaming\\aria2desktop\\aria2.conf',
        'C:\\Users\\t\\AppData\\Roaming\\Aria2Desktop'
      )).toBe(true)
    })
  })

  it('findPortOccupant：Windows 上先 netstat 取 pid，再用 PowerShell 取命令行', async () => {
    h.execFileSync.mockImplementation((command, args) => {
      if (command === 'netstat') return '  TCP    127.0.0.1:6800         0.0.0.0:0              LISTENING       4321\n'
      expect(command).toBe('powershell.exe')
      expect(args.join(' ')).toContain("'ProcessId=4321'")
      return '"C:\\Tools\\aria2c.exe" --conf-path=C:\\Users\\t\\AppData\\Roaming\\Aria2Desktop\\aria2.conf\r\n'
    })

    const occupant = await withPlatformAsync('win32', () => findPortOccupant(6800))

    expect(occupant).toEqual({
      pid: 4321,
      name: 'aria2c.exe',
      commandLine: '"C:\\Tools\\aria2c.exe" --conf-path=C:\\Users\\t\\AppData\\Roaming\\Aria2Desktop\\aria2.conf'
    })
  })

  it('findPortOccupant：同一端口对应多个 pid、系统命令不可用时返回 null', async () => {
    h.execFileSync.mockImplementation(() => {
      throw new Error('spawn netstat ENOENT')
    })
    expect(await withPlatformAsync('win32', () => findPortOccupant(6800))).toBeNull()

    h.execFileSync.mockImplementation(() => '  TCP    0.0.0.0:6800   0.0.0.0:0   LISTENING   1\n  TCP    [::]:6800    [::]:0    LISTENING   2\n')
    expect(await withPlatformAsync('win32', () => findPortOccupant(6800))).toBeNull()
  })

  it('findPortOccupant：类 Unix 上用 ss/lsof 取 pid、ps 取命令行', async () => {
    h.execFileSync.mockImplementation((command, args) => {
      if (command === 'ss') return 'LISTEN 0 128 127.0.0.1:6800 0.0.0.0:* users:(("aria2c",pid=4321,fd=7))\n'
      if (command === 'lsof') return 'p4321\n'
      expect(command).toBe('ps')
      expect(args).toEqual(['-o', 'args=', '-p', '4321'])
      return 'aria2c --conf-path=/home/me/.config/Aria2Desktop/aria2.conf'
    })
    const expected = { pid: 4321, name: 'aria2c', commandLine: 'aria2c --conf-path=/home/me/.config/Aria2Desktop/aria2.conf' }
    expect(await withPlatformAsync('linux', () => findPortOccupant(6800))).toEqual(expected)

    // macOS 没有 ss，直接走 lsof
    h.execFileSync.mockImplementation((command, args) => {
      if (command === 'ps') return 'aria2c --conf-path=/home/me/.config/Aria2Desktop/aria2.conf'
      expect(command).toBe('lsof')
      expect(args).toEqual(['-nP', '-iTCP:6800', '-sTCP:LISTEN', '-F', 'p'])
      return 'p4321\n'
    })
    expect(await withPlatformAsync('darwin', () => findPortOccupant(6800))).toEqual(expected)
  })
})
