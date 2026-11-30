import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  state: {
    settings: undefined as Record<string, unknown> | undefined,
    engineInfo: { isRunning: true, pid: undefined as number | undefined },
    rpc: (async (_options: Record<string, unknown>) => undefined) as (options: Record<string, unknown>) => Promise<unknown>
  }
}))

vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.state.settings }))
vi.mock('../../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({ host: '127.0.0.1', port: 6800, protocol: 'http', path: '/jsonrpc', secret: '' }) }))
vi.mock('../../utils/aria2Rpc', () => ({ callAria2Rpc: (options: Record<string, unknown>) => h.state.rpc(options) }))
vi.mock('../../utils/mcpCore', () => ({ pickTaskName: (task: Record<string, unknown>) => 'name-' + String(task.gid ?? '') }))

import { applyTaskAction, buildStatusResponse, buildTasksSnapshot, type TaskHost } from './tasks'

function makeHost(): TaskHost & { logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } } {
  return {
    logger: { info: vi.fn(), warn: vi.fn() },
    deps: { getAppVersion: () => '1.5.1', getEngineProcessInfo: () => h.state.engineInfo }
  } as unknown as TaskHost & { logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } }
}

beforeEach(() => {
  h.state.settings = undefined
  h.state.engineInfo = { isRunning: true, pid: undefined }
  h.state.rpc = async () => undefined
})

describe('buildStatusResponse', () => {
  it('引擎运行中时取版本，downloadDir 优先 aria2.downloadDir', async () => {
    h.state.settings = { aria2: { downloadDir: 'D:\\aria' }, download: { defaultDir: 'D:\\default' } }
    h.state.engineInfo = { isRunning: true, pid: 1234 }
    h.state.rpc = async () => ({ version: '2.0.0' })
    const result = await buildStatusResponse(makeHost())
    expect(result).toEqual({
      ok: true,
      appVersion: '1.5.1',
      engine: { running: true, pid: 1234, version: '2.0.0' },
      downloadDir: 'D:\\aria'
    })
  })

  it('引擎未运行时不调用 RPC，downloadDir 回落到 download.defaultDir，pid 为 null', async () => {
    h.state.settings = { aria2: { downloadDir: '' }, download: { defaultDir: 'D:\\default' } }
    h.state.engineInfo = { isRunning: false, pid: undefined }
    let calls = 0
    h.state.rpc = async () => {
      calls += 1
      return { version: 'should-not-use' }
    }
    const result = await buildStatusResponse(makeHost())
    expect(calls).toBe(0)
    expect(result).toEqual({
      ok: true,
      appVersion: '1.5.1',
      engine: { running: false, pid: null, version: '' },
      downloadDir: 'D:\\default'
    })
  })

  it('settings 缺失时 downloadDir 为空串，RPC 无 version 字段时版本为空串', async () => {
    h.state.settings = undefined
    h.state.rpc = async () => ({})
    const result = await buildStatusResponse(makeHost())
    expect((result.engine as Record<string, unknown>).version).toBe('')
    expect(result.downloadDir).toBe('')
  })

  it('RPC 取版本抛错时不影响 running 判定', async () => {
    h.state.engineInfo = { isRunning: true, pid: 7 }
    h.state.rpc = async () => {
      throw new Error('busy')
    }
    const result = await buildStatusResponse(makeHost())
    expect((result.engine as Record<string, unknown>)).toEqual({ running: true, pid: 7, version: '' })
  })
})

describe('buildTasksSnapshot', () => {
  it('合并 active/waiting/stopped 并透传 globalStat，list 为空时用空数组', async () => {
    h.state.settings = { aria2: {} }
    h.state.rpc = async (options) => {
      const method = String(options.method)
      if (method === 'aria2.tellActive') return [{ gid: 'a1' }]
      if (method === 'aria2.tellWaiting') return [{ gid: 'w1' }]
      if (method === 'aria2.tellStopped') return undefined
      if (method === 'aria2.getGlobalStat') return { downloadSpeed: '100', uploadSpeed: '5', numActive: '1', numWaiting: '0', numStopped: '2' }
      return undefined
    }
    const result = await buildTasksSnapshot(makeHost())
    expect(result).toEqual({
      ok: true,
      tasks: [
        { gid: 'a1', status: undefined, name: 'name-a1', totalLength: undefined, completedLength: undefined, downloadSpeed: undefined, files: undefined, bittorrent: undefined, errorCode: undefined, errorMessage: undefined },
        { gid: 'w1', status: undefined, name: 'name-w1', totalLength: undefined, completedLength: undefined, downloadSpeed: undefined, files: undefined, bittorrent: undefined, errorCode: undefined, errorMessage: undefined }
      ],
      stats: { downloadSpeed: '100', uploadSpeed: '5', numActive: '1', numWaiting: '0', numStopped: '2' }
    })
  })

  it('所有列表与 globalStat 都缺失时任务为空、统计全为 0 字符串', async () => {
    h.state.rpc = async () => undefined
    const result = await buildTasksSnapshot(makeHost())
    expect(result).toEqual({
      ok: true,
      tasks: [],
      stats: { downloadSpeed: '0', uploadSpeed: '0', numActive: '0', numWaiting: '0', numStopped: '0' }
    })
  })

  it('Error 抛出时返回 engine_unavailable 并记录 warn', async () => {
    h.state.rpc = async () => {
      throw new Error('rpc down')
    }
    const host = makeHost()
    const result = await buildTasksSnapshot(host)
    expect(result).toEqual({ ok: false, code: 'engine_unavailable', error: 'rpc down' })
    expect(host.logger.warn).toHaveBeenCalledWith('读取任务列表失败: rpc down')
  })

  it('非 Error 抛出时用 String 翻译', async () => {
    h.state.rpc = async () => {
      throw 'plain down'
    }
    const result = await buildTasksSnapshot(makeHost())
    expect(result).toEqual({ ok: false, code: 'engine_unavailable', error: 'plain down' })
  })
})

describe('applyTaskAction', () => {
  it('pause 调用 aria2.pause', async () => {
    const methods: string[] = []
    h.state.rpc = async (options) => { methods.push(String(options.method)); return 'OK' }
    expect(await applyTaskAction(makeHost(), 'pause', 'g1')).toEqual({ ok: true })
    expect(methods).toEqual(['aria2.pause'])
  })

  it('resume 调用 aria2.unpause', async () => {
    const methods: string[] = []
    h.state.rpc = async (options) => { methods.push(String(options.method)); return 'OK' }
    expect(await applyTaskAction(makeHost(), 'resume', 'g1')).toEqual({ ok: true })
    expect(methods).toEqual(['aria2.unpause'])
  })

  it('remove 在 removeDownloadResult 失败时仍返回 ok', async () => {
    const methods: string[] = []
    h.state.rpc = async (options) => {
      methods.push(String(options.method))
      if (options.method === 'aria2.removeDownloadResult') throw new Error('already gone')
      return 'OK'
    }
    expect(await applyTaskAction(makeHost(), 'remove', 'g1')).toEqual({ ok: true })
    expect(methods).toEqual(['aria2.remove', 'aria2.removeDownloadResult'])
  })

  it('Error 失败时返回 engine_unavailable', async () => {
    h.state.rpc = async () => {
      throw new Error('pause failed')
    }
    const host = makeHost()
    const result = await applyTaskAction(host, 'pause', 'g1')
    expect(result).toEqual({ ok: false, code: 'engine_unavailable', error: 'pause failed' })
    expect(host.logger.warn).toHaveBeenCalledWith('任务操作 pause 失败: pause failed')
  })

  it('非 Error 失败时用 String 翻译', async () => {
    h.state.rpc = async () => {
      throw 'resume plain'
    }
    const result = await applyTaskAction(makeHost(), 'resume', 'g1')
    expect(result).toEqual({ ok: false, code: 'engine_unavailable', error: 'resume plain' })
  })
})
