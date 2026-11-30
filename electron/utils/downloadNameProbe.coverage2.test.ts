import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeDownloadFileName } from './downloadNameProbe'
import type { ProbeLookup } from './extensionApiCore'

/** 补充 response.body.cancel() 返回 rejected Promise 时必须静默忽略的分支。 */
const publicLookup: ProbeLookup = async () => ['93.184.216.34']

function response(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-disposition': 'attachment; filename="file.zip"' }),
    body: undefined as undefined | { cancel: () => Promise<void> },
    ...overrides
  }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('probeDownloadFileName 正文取消异常', () => {
  it('body.cancel 拒绝时仍正常返回文件名，不抛未处理异常', async () => {
    const cancel = vi.fn(() => Promise.reject(new Error('stream already closed')))
    vi.stubGlobal('fetch', vi.fn(async () => response({ body: { cancel } })))
    await expect(probeDownloadFileName('https://example.com/file.zip', 1000, publicLookup)).resolves.toBe('file.zip')
    await new Promise(resolve => setImmediate(resolve))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('body 不存在时不会访问 cancel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response()))
    await expect(probeDownloadFileName('https://example.com/a.zip', 1000, publicLookup)).resolves.toBe('file.zip')
  })
})
