import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  settings: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  userDataThrows: false,
  userData: '',
  writeThrows: false
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string): string => {
      if (name === 'userData') {
        if (h.userDataThrows) throw new Error('no userData available')
        return h.userData
      }
      return ''
    }
  }
}))
vi.mock('../utils/logger', () => ({
  createLogger: () => ({ info: h.info, warn: h.warn, error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: h.rpc }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: h.settings }))
vi.mock('../utils/activeRpcConfig', () => ({
  activeRpcOptions: () => ({ host: '127.0.0.1', port: 6801, protocol: 'http', path: '/jsonrpc', secret: 's' })
}))
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    default: actual,
    mkdirSync: (...args: any[]) => (actual.mkdirSync as any)(...args),
    renameSync: (...args: any[]) => (actual.renameSync as any)(...args),
    writeFileSync: (...args: any[]) => {
      if (h.writeThrows) {
        h.writeThrows = false
        throw new Error('disk full')
      }
      return (actual.writeFileSync as any)(...args)
    }
  }
})

import { DownloadScheduler } from './downloadScheduler'

let tmpDir = ''

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-05-20T03:00:00'))
  h.rpc.mockReset()
  h.rpc.mockResolvedValue({})
  h.settings.mockReset()
  h.settings.mockReturnValue({
    aria2: { port: 6801, secret: 's' },
    downloadSchedule: { enabled: false, rules: [] }
  } as never)
  h.info.mockReset()
  h.warn.mockReset()
  h.userDataThrows = false
  h.userData = ''
  h.writeThrows = false
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-cov2-'))
})

afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('downloadScheduler 补测：userData 缺失与落盘失败', () => {
  it('拿不到 userData 时 stateFilePath 返回 null（本次运行不落盘）', () => {
    h.userDataThrows = true
    const scheduler = new DownloadScheduler()
    expect((scheduler as any).stateFilePath()).toBeNull()
  })

  it('写调度记录失败时只记 warn 且不抛出', () => {
    const scheduler = new DownloadScheduler(tmpDir)
    h.writeThrows = true
    expect(() => (scheduler as any).persistSchedulerPaused()).not.toThrow()
    expect(h.warn).toHaveBeenCalledWith('[DownloadScheduler] 调度记录写入失败:', expect.any(Error))
  })

  it('调度记录顶层不是对象时按没有记录处理（不告警）', () => {
    fs.writeFileSync(path.join(tmpDir, 'download-schedule-state.json'), 'null', 'utf-8')
    const scheduler = new DownloadScheduler(tmpDir)
    scheduler.check()
    expect(h.warn).not.toHaveBeenCalled()
    expect((scheduler as any).schedulerPaused.size).toBe(0)
  })

  it('schedulerPaused 不是数组时按没有记录处理（不告警）', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'download-schedule-state.json'),
      JSON.stringify({ schedulerPaused: { 0: 'g1' } }),
      'utf-8'
    )
    const scheduler = new DownloadScheduler(tmpDir)
    scheduler.check()
    expect(h.warn).not.toHaveBeenCalled()
    expect((scheduler as any).schedulerPaused.size).toBe(0)
  })
})
