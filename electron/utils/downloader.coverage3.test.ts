import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

interface Spec {
  statusCode?: number
  omitStatus?: boolean
  headers?: Record<string, string>
  chunks?: Buffer[]
  requestError?: unknown
  responseError?: unknown
}

const h = vi.hoisted(() => ({
  script: [] as Spec[],
  requestCount: 0
}))

vi.mock('electron', () => ({
  net: {
    request: () => {
      const spec = h.script[Math.min(h.requestCount, h.script.length - 1)]
      h.requestCount++
      const req = new EventEmitter() as EventEmitter & { end: () => void; abort: () => void }
      req.end = () => {
        queueMicrotask(() => {
          if (spec.requestError !== undefined) {
            req.emit('error', spec.requestError)
            return
          }
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number | undefined
            headers: Record<string, string>
          }
          const chunks = spec.chunks ?? []
          const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
          res.statusCode = spec.omitStatus ? undefined : (spec.statusCode ?? 200)
          res.headers = spec.headers ?? { 'content-length': String(total) }
          req.emit('response', res)
          for (const chunk of chunks) res.emit('data', chunk)
          if (spec.responseError !== undefined) res.emit('error', spec.responseError)
          else res.emit('end')
        })
      }
      req.abort = () => {}
      return req
    }
  },
  session: { fromPartition: () => ({ setProxy: async () => {} }) }
}))

let tmpRoot = ''
async function load() {
  vi.resetModules()
  return await import('./downloader')
}

beforeEach(() => {
  h.script = []
  h.requestCount = 0
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'downloader-cov3-'))
})

afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe('downloader 分支补测', () => {
  it('request 抛出非 Error 时转换成 Error 并重试', { timeout: 30000 }, async () => {
    vi.useFakeTimers()
    const { downloadToFile } = await load()
    h.script = [{ requestError: 'plain-request-failure' }]
    const dest = path.join(tmpRoot, 'fail.bin')
    const pending = downloadToFile('https://example.invalid/a', dest)
    const assertion = expect(pending).rejects.toThrow('plain-request-failure')
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
    expect(h.requestCount).toBe(3)
  })

  it('响应缺少 statusCode 时按 0 处理并失败', { timeout: 30000 }, async () => {
    vi.useFakeTimers()
    const { downloadToFile } = await load()
    h.script = [{ omitStatus: true, chunks: [Buffer.from('x')] }]
    const pending = downloadToFile('https://example.invalid/a', path.join(tmpRoot, 'x.bin'))
    const assertion = expect(pending).rejects.toThrow('下载失败：HTTP 0')
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
  })

  it('缺少 content-length 时仍写入文件并以实际字节数回报进度', async () => {
    const { downloadToFile } = await load()
    const payload = Buffer.from('no-length-body', 'utf8')
    h.script = [{ headers: {}, chunks: [payload] }]
    const dest = path.join(tmpRoot, 'ok.bin')
    const progress: Array<{ percent: number; transferred: number; total: number }> = []
    await downloadToFile('https://example.invalid/a', dest, item => progress.push(item))
    expect(fs.readFileSync(dest)).toEqual(payload)
    expect(progress[progress.length - 1]).toEqual({ percent: 100, transferred: payload.length, total: payload.length })
  })

  it('响应流 error 事件携带非 Error 时转换后失败', { timeout: 30000 }, async () => {
    vi.useFakeTimers()
    const { downloadToFile } = await load()
    h.script = [{ chunks: [Buffer.from('part')], responseError: 'plain-stream-failure' }]
    const pending = downloadToFile('https://example.invalid/a', path.join(tmpRoot, 's.bin'))
    const assertion = expect(pending).rejects.toThrow('plain-stream-failure')
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
  })

  it('fetchText 的 request error 非 Error 时转换并重试', { timeout: 30000 }, async () => {
    vi.useFakeTimers()
    const { fetchText } = await load()
    h.script = [{ requestError: 'plain-fetch-failure' }]
    const pending = fetchText('https://example.invalid/text')
    const assertion = expect(pending).rejects.toThrow('plain-fetch-failure')
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
    expect(h.requestCount).toBe(3)
  })

  it('fetchText 缺少 statusCode 时按 0 处理并失败', { timeout: 30000 }, async () => {
    vi.useFakeTimers()
    const { fetchText } = await load()
    h.script = [{ omitStatus: true }]
    const pending = fetchText('https://example.invalid/text')
    const assertion = expect(pending).rejects.toThrow('获取校验文件失败：HTTP 0')
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
  })

  it('fetchText 响应流 error 非 Error 时转换后失败', { timeout: 30000 }, async () => {
    vi.useFakeTimers()
    const { fetchText } = await load()
    h.script = [{ chunks: [Buffer.from('x')], responseError: 'plain-fetch-stream' }]
    const pending = fetchText('https://example.invalid/text')
    const assertion = expect(pending).rejects.toThrow('plain-fetch-stream')
    await vi.advanceTimersByTimeAsync(10000)
    await assertion
  })
})
