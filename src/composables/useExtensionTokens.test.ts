/**
 * 已配对扩展令牌 composable 单测。
 *
 * 覆盖：加载并保存列表、旧版 preload 缺方法时的降级、主进程返回异常形态的兜底、
 * 加载失败保留上一帧、撤销的成功 / 记录已不存在 / 抛错三条分支。
 * 撤销入口此前在应用里并不存在（主进程的 revokeExtension 没有任何调用方）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

import { useExtensionTokens } from '@/composables/useExtensionTokens'
import type { PairedExtension } from '@/types/electron'

const h = vi.hoisted(() => ({
  list: vi.fn(),
  revoke: vi.fn()
}))

const EXT_ID = 'abcdefghijklmnopqrstuvwxyzabcdef'

function makeRow(overrides: Partial<PairedExtension> = {}): PairedExtension {
  return {
    extensionId: EXT_ID,
    extensionName: 'Aria2 Desktop 扩展',
    origin: `chrome-extension://${EXT_ID}`,
    scopes: ['download:add', 'tasks:read'],
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_001_000,
    tokenPreview: 'abcd1234',
    ...overrides
  }
}

let tokens: ReturnType<typeof useExtensionTokens>

beforeEach(() => {
  h.list.mockReset()
  h.revoke.mockReset()
  vi.stubGlobal('window', {
    electronAPI: { listPairedExtensions: h.list, revokePairedExtension: h.revoke }
  })
  tokens = useExtensionTokens()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useExtensionTokens', () => {
  it('加载：经 IPC 取已配对扩展并保存列表', async () => {
    const rows = [makeRow(), makeRow({ extensionId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })]
    h.list.mockResolvedValue(rows)

    await expect(tokens.load()).resolves.toBe(true)
    expect(tokens.paired.value).toEqual(rows)
    expect(tokens.error.value).toBeNull()
  })

  it('旧版 preload 没有这两个方法时不报错：列表保持为空、撤销直接判失败', async () => {
    vi.stubGlobal('window', { electronAPI: {} })

    await expect(tokens.load()).resolves.toBe(false)
    await expect(tokens.revoke(EXT_ID)).resolves.toBe(false)
    expect(tokens.paired.value).toEqual([])
    expect(h.list).not.toHaveBeenCalled()
    expect(h.revoke).not.toHaveBeenCalled()
  })

  it('主进程返回失败对象（未授权 / 读取失败）时判失败并保留列表，不显示成"没有已配对扩展"', async () => {
    const unauthorized = { success: false, error: 'Unauthorized' }
    h.list.mockResolvedValueOnce([makeRow()]).mockResolvedValueOnce(unauthorized)

    await tokens.load()
    await expect(tokens.load()).resolves.toBe(false)
    expect(tokens.error.value).toEqual(unauthorized)
    expect(tokens.paired.value).toEqual([makeRow()])
  })

  it('加载失败时保留上一次的列表并记录错误', async () => {
    const rows = [makeRow()]
    h.list.mockResolvedValueOnce(rows).mockRejectedValueOnce(new Error('IPC failed'))

    await tokens.load()
    await expect(tokens.load()).resolves.toBe(false)
    expect(tokens.paired.value).toEqual(rows)
    expect((tokens.error.value as Error).message).toBe('IPC failed')
  })

  it('撤销成功：按扩展 ID 调用撤销并把它从列表移除', async () => {
    const other = makeRow({ extensionId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })
    h.list.mockResolvedValue([makeRow(), other])
    h.revoke.mockResolvedValue(1)

    await tokens.load()
    await expect(tokens.revoke(EXT_ID)).resolves.toBe(true)
    expect(h.revoke).toHaveBeenCalledTimes(1)
    expect(h.revoke).toHaveBeenCalledWith(EXT_ID)
    expect(tokens.paired.value).toEqual([other])
  })

  it('撤销返回 0（记录已不存在）：刷新列表并如实报告失败', async () => {
    h.list.mockResolvedValueOnce([makeRow()]).mockResolvedValueOnce([])
    h.revoke.mockResolvedValue(0)

    await tokens.load()
    await expect(tokens.revoke(EXT_ID)).resolves.toBe(false)
    expect(h.list).toHaveBeenCalledTimes(2)
    expect(tokens.paired.value).toEqual([])
    expect(tokens.error.value).toBeNull()
  })

  it('撤销抛错：列表不变并记录错误', async () => {
    h.list.mockResolvedValue([makeRow()])
    h.revoke.mockRejectedValue(new Error('boom'))

    await tokens.load()
    await expect(tokens.revoke(EXT_ID)).resolves.toBe(false)
    expect(tokens.paired.value).toEqual([makeRow()])
    expect((tokens.error.value as Error).message).toBe('boom')
  })
})
