import { describe, expect, it, vi } from 'vitest'
import {
  normalizeFileUrl,
  isSenderAuthorized,
  wrapSecureHandler,
  wrapSecureListener,
  DEV_ALLOWED_ORIGINS
} from './ipcSecurityCore'

/**
 * ipcSecurityCore 覆盖率补测：
 * - file:// URL 归一化的 host/盘符写法与平台分支
 * - 同目录兜底放行（带与不带尾部斜杠）
 * - async handler reject / sync throw / listener throw 的 onError 收敛
 */
describe('normalizeFileUrl 边界', () => {
  it('file:// 后直接跟盘符时把 host 段并回路径', () => {
    const normalized = normalizeFileUrl('file://C:/App/dist/vue/index.html')
    // 只有 Windows 分支会小写归一；类 Unix 保留原盘符大小写
    const expectedPath = process.platform === 'win32' ? 'c:/app/dist/vue/index.html' : 'C:/App/dist/vue/index.html'
    expect(normalized).toContain(expectedPath)
    expect(normalized).toBe(normalizeFileUrl('file:///C:/App/dist/vue/index.html'))
  })

  it('去掉 hash 与 query 后相等', () => {
    expect(normalizeFileUrl('file:///C:/App/index.html#/downloading?x=1'))
      .toBe(normalizeFileUrl('file:///C:/App/index.html'))
  })

  it('非 Windows 平台不做小写归一', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' })
    try {
      expect(normalizeFileUrl('file:///C:/App/Index.html')).toContain('C:/App/Index.html')
    } finally {
      if (original) Object.defineProperty(process, 'platform', original)
    }
  })

  it('无法解析的原始字符串原样返回', () => {
    expect(normalizeFileUrl('not a url')).toBe('not a url')
  })
})

describe('isSenderAuthorized 同目录兜底', () => {
  const base = {
    isMainWindow: true,
    isPackaged: true,
    senderUrl: 'file:///C:/App/dist/vue/page.html'
  }

  it('入口目录带尾部斜杠时同目录文件放行', () => {
    expect(isSenderAuthorized({
      ...base,
      allowedFileUrl: 'file:///C:/App/dist/vue/index.html',
      allowedFileDirUrl: 'file:///C:/App/dist/vue/'
    })).toBe(true)
  })

  it('入口目录不带尾部斜杠时也放行', () => {
    expect(isSenderAuthorized({
      ...base,
      allowedFileUrl: 'file:///C:/App/dist/vue/index.html',
      allowedFileDirUrl: 'file:///C:/App/dist/vue'
    })).toBe(true)
  })

  it('目录之外的本地页面拒绝', () => {
    expect(isSenderAuthorized({
      ...base,
      senderUrl: 'file:///C:/Users/Public/evil.html',
      allowedFileUrl: 'file:///C:/App/dist/vue/index.html',
      allowedFileDirUrl: 'file:///C:/App/dist/vue'
    })).toBe(false)
  })

  it('开发态允许精确 origin，但拒绝前缀相似的 origin', () => {
    expect(isSenderAuthorized({
      isMainWindow: true,
      isPackaged: false,
      senderUrl: DEV_ALLOWED_ORIGINS[0] + '/index.html'
    })).toBe(true)
    expect(isSenderAuthorized({
      isMainWindow: true,
      isPackaged: false,
      senderUrl: 'http://localhost:5173.evil.com/index.html'
    })).toBe(false)
  })

  it('开发态畸形 URL 落入 file:// 判定并被拒绝', () => {
    expect(isSenderAuthorized({
      isMainWindow: true,
      isPackaged: false,
      senderUrl: '::::'
    })).toBe(false)
  })
})

describe('wrapSecureHandler 异常收敛', () => {
  it('异步 handler reject 时调用 onError 并返回失败值', async () => {
    const onError = vi.fn()
    const wrapped = wrapSecureHandler(
      async () => { throw new Error('async boom') },
      () => true,
      { success: false },
      onError
    )
    await expect(wrapped({})).resolves.toEqual({ success: false })
    expect(onError).toHaveBeenCalledTimes(1)
    expect((onError.mock.calls[0][0] as Error).message).toBe('async boom')
  })

  it('异步 handler reject 且未提供 onError 时仍返回失败值', async () => {
    const wrapped = wrapSecureHandler(async () => { throw new Error('silent') }, () => true, '')
    await expect(wrapped({})).resolves.toBe('')
  })

  it('同步 handler 抛错时调用 onError 并返回失败值', () => {
    const onError = vi.fn()
    const wrapped = wrapSecureHandler(
      () => { throw new Error('sync boom') },
      () => true,
      [],
      onError
    )
    expect(wrapped({})).toEqual([])
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('未授权时不执行 handler 且不触发 onError', () => {
    const handler = vi.fn()
    const onError = vi.fn()
    const wrapped = wrapSecureHandler(handler, () => false, 'denied', onError)
    expect(wrapped({})).toBe('denied')
    expect(handler).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('wrapSecureListener 异常收敛', () => {
  it('listener 抛错时调用 onError，不向外冒泡', () => {
    const onError = vi.fn()
    const wrapped = wrapSecureListener(() => { throw new Error('listener boom') }, () => true, onError)
    expect(() => wrapped({})).not.toThrow()
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('未提供 onError 时 listener 抛错也被吞掉', () => {
    const wrapped = wrapSecureListener(() => { throw new Error('silent') }, () => true)
    expect(() => wrapped({})).not.toThrow()
  })

  it('未授权时不调用 listener', () => {
    const listener = vi.fn()
    wrapSecureListener(listener, () => false)({})
    expect(listener).not.toHaveBeenCalled()
  })
})

describe('normalizeFileUrl 非 file 协议与同目录缺省', () => {
  it('非 file 协议不拼接 host 前缀', () => {
    expect(normalizeFileUrl('https://Example.com/a/b?x=1#h')).toBe('https:///a/b')
  })

  it('同目录但未提供目录 URL 时拒绝', () => {
    expect(isSenderAuthorized({
      isMainWindow: true,
      isPackaged: true,
      senderUrl: 'file:///C:/App/dist/vue/other.html',
      allowedFileUrl: 'file:///C:/App/dist/vue/index.html'
    })).toBe(false)
  })
})
