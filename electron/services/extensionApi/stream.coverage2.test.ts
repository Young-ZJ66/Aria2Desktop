import { beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'

const h = vi.hoisted(() => ({
  state: {
    ytdlpAvailable: true,
    baseDir: '/custom/downloads',
    started: { success: true, id: 'stream-1' } as Record<string, unknown>,
    pauseResult: true,
    resumeResult: true,
    startRequest: null as null | Record<string, unknown>,
    eventSink: null as null | ((event: unknown) => void),
    discardCalls: [] as string[],
    forgetCalls: [] as string[],
    settings: {} as Record<string, unknown> | undefined
  }
}))

vi.mock('electron', () => ({ app: { getPath: () => '/system-downloads' } }))
vi.mock('../../utils/settingsAccessor', () => ({ getSettingsFresh: () => h.state.settings }))
vi.mock('../../../src/shared/fileCategories', () => ({ resolveBaseDownloadDir: () => h.state.baseDir }))
vi.mock('../ytdlpService', () => ({ checkYtdlpAvailable: async () => ({ available: h.state.ytdlpAvailable }) }))
vi.mock('../streamDownloadService', () => ({
  startStreamDownload: async (request: Record<string, unknown>, sink: (event: unknown) => void) => {
    h.state.startRequest = request
    h.state.eventSink = sink
    return h.state.started
  },
  pauseStreamDownload: () => h.state.pauseResult,
  resumeStreamDownload: async () => h.state.resumeResult,
  discardStreamDownload: async (id: string) => { h.state.discardCalls.push(id) },
  forgetStreamTask: (id: string) => { h.state.forgetCalls.push(id) }
}))

import { applyStreamTaskAction, startStreamForUrl, type StreamStartHost } from './stream'

const res = {} as http.ServerResponse

function makeHost() {
  const send = vi.fn()
  const sendStreamEvent = vi.fn()
  const host = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    send,
    deps: { sendStreamEvent }
  }
  return { host: host as unknown as StreamStartHost & { send: ReturnType<typeof vi.fn> }, send, sendStreamEvent }
}

beforeEach(() => {
  h.state.ytdlpAvailable = true
  h.state.baseDir = '/custom/downloads'
  h.state.started = { success: true, id: 'stream-1' }
  h.state.pauseResult = true
  h.state.resumeResult = true
  h.state.startRequest = null
  h.state.eventSink = null
  h.state.discardCalls = []
  h.state.forgetCalls = []
  h.state.settings = {}
})

describe('startStreamForUrl', () => {
  it('yt-dlp 不可用时直接返回 ytdlp_missing', async () => {
    h.state.ytdlpAvailable = false
    const { host, send } = makeHost()
    await startStreamForUrl(host, res, 'https://example.com/video', 'title')
    expect(send).toHaveBeenCalledWith(res, 200, { ok: false, code: 'ytdlp_missing', error: 'yt-dlp is not installed in the app' })
    expect(h.state.startRequest).toBeNull()
  })

  it('配置了下载目录时使用配置目录，标题截断到 200 字符并转发事件', async () => {
    const { host, send, sendStreamEvent } = makeHost()
    const title = 'x'.repeat(250)
    await startStreamForUrl(host, res, 'https://example.com/video', title)
    expect(h.state.startRequest).toEqual({ url: 'https://example.com/video', title: 'x'.repeat(200), outputDir: '/custom/downloads' })
    const sink = h.state.eventSink!
    const event = { type: 'progress', percent: 10 }
    sink(event)
    expect(sendStreamEvent).toHaveBeenCalledWith(event)
    expect(send).toHaveBeenCalledWith(res, 200, { ok: true, id: 'stream-1' })
  })

  it('未配置目录时回落到系统下载目录，非字符串标题传 undefined', async () => {
    h.state.baseDir = ''
    h.state.started = { success: false, code: 'spawn_failed', error: 'spawn failed' }
    const { host, send } = makeHost()
    await startStreamForUrl(host, res, 'https://example.com/video', 42)
    expect(h.state.startRequest).toEqual({ url: 'https://example.com/video', title: undefined, outputDir: '/system-downloads' })
    expect(send).toHaveBeenCalledWith(res, 200, { ok: false, code: 'spawn_failed', error: 'spawn failed' })
  })

  it('settings 完全缺失时 resolveBaseDownloadDir 收到 undefined 并回落到系统下载目录', async () => {
    h.state.settings = undefined
    h.state.baseDir = ''
    const { host, send } = makeHost()
    await startStreamForUrl(host, res, 'https://example.com/video', 'title')
    expect(h.state.startRequest).toEqual({ url: 'https://example.com/video', title: 'title', outputDir: '/system-downloads' })
    expect(send).toHaveBeenCalledWith(res, 200, { ok: true, id: 'stream-1' })
  })

  it('失败结果缺少 code/error 时回落到 failed/Failed', async () => {
    h.state.started = { success: false }
    const { host, send } = makeHost()
    await startStreamForUrl(host, res, 'https://example.com/video', undefined)
    expect(send).toHaveBeenCalledWith(res, 200, { ok: false, code: 'failed', error: 'Failed' })
  })
})

describe('applyStreamTaskAction', () => {
  it('pause 有进程时 ok，无进程时 not_running', async () => {
    h.state.pauseResult = true
    expect(await applyStreamTaskAction('pause', 's1')).toEqual({ ok: true })
    h.state.pauseResult = false
    expect(await applyStreamTaskAction('pause', 's1')).toEqual({ ok: false, code: 'not_running', error: 'Task is not running' })
  })

  it('resume 成功与未暂停两种结果', async () => {
    h.state.resumeResult = true
    expect(await applyStreamTaskAction('resume', 's1')).toEqual({ ok: true })
    h.state.resumeResult = false
    expect(await applyStreamTaskAction('resume', 's1')).toEqual({ ok: false, code: 'not_paused', error: 'Task is not paused' })
  })

  it('remove 终止进程并遗忘任务，返回 ok', async () => {
    expect(await applyStreamTaskAction('remove', 's9')).toEqual({ ok: true })
    expect(h.state.discardCalls).toEqual(['s9'])
    expect(h.state.forgetCalls).toEqual(['s9'])
  })
})
