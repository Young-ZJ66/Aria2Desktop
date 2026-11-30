import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExtensionTokenStore, TOKEN_FILE_NAME } from './extensionTokenStore'
import type { ExtensionTokenRecord } from './extensionApiCore'

let dir: string
let filePath: string
let warn: (message: string, error?: unknown) => void

function record(overrides: Partial<ExtensionTokenRecord> = {}): ExtensionTokenRecord {
  return {
    token: 'ext_' + 'a'.repeat(43),
    scopes: ['tasks:read'],
    extensionId: 'ndikflbmajhflfndbjblihkifnfbmdon',
    extensionName: 'Aria2 Desktop Helper',
    origin: 'chrome-extension://ndikflbmajhflfndbjblihkifnfbmdon',
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

function store(): ExtensionTokenStore {
  return new ExtensionTokenStore(filePath, { warn })
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-ext-token-cov2-'))
  filePath = path.join(dir, TOKEN_FILE_NAME)
  warn = vi.fn() as unknown as (message: string, error?: unknown) => void
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('ExtensionTokenStore coverage2：记录形态边界', () => {
  it('数组形式的记录整条丢弃（不会被当成对象字段读取）', () => {
    fs.writeFileSync(filePath, JSON.stringify([record(), [record()]]), 'utf8')
    expect(store().list()).toEqual([record()])
  })

  it('scopes 非数组、extensionName 非字符串、lastSeenAt 非有限数一律丢弃', () => {
    const good = record()
    const bad = [
      { ...record(), scopes: 'tasks:read' },
      { ...record(), extensionName: 7 },
      { ...record(), lastSeenAt: Number.NaN },
      { ...record(), createdAt: Number.POSITIVE_INFINITY }
    ]
    fs.writeFileSync(filePath, JSON.stringify([good, ...bad]), 'utf8')
    expect(store().list()).toEqual([good])
  })

  it('extensionId 超过 128 字符、origin 超过 256 字符时丢弃', () => {
    const good = record()
    const bad = [
      record({ extensionId: 'x'.repeat(129) }),
      record({ origin: 'https://' + 'x'.repeat(250) })
    ]
    fs.writeFileSync(filePath, JSON.stringify([good, ...bad]), 'utf8')
    expect(store().list()).toEqual([good])
  })
})

describe('ExtensionTokenStore coverage2：文件指纹缓存', () => {
  it('文件未变时第二次 list 命中缓存并返回同一数组引用', () => {
    const s = store()
    s.add(record())
    const first = s.list()
    const second = s.list()
    expect(second).toBe(first)
  })

  it('缓存存在但文件被外部改写（指纹变化）时重新解析', () => {
    const s = store()
    s.add(record({ token: 'ext_' + 'a'.repeat(43) }))
    expect(s.list()).toHaveLength(1)

    const replacement = record({ token: 'ext_' + 'b'.repeat(43), extensionId: 'other-ext' })
    fs.writeFileSync(filePath, JSON.stringify([replacement]), 'utf8')
    expect(s.list()).toEqual([replacement])
  })

  it('缓存存在但文件被删除时重新读取并回落为空列表', () => {
    const s = store()
    s.add(record())
    expect(s.list()).toHaveLength(1)
    fs.rmSync(filePath)
    expect(s.list()).toEqual([])
  })
})

describe('ExtensionTokenStore coverage2：非数组文件与空 records 落盘', () => {
  it('文件内容是 JSON 对象而非数组时 list 返回空列表', () => {
    fs.writeFileSync(filePath, JSON.stringify({ token: 'not-an-array' }), 'utf8')
    expect(store().list()).toEqual([])
  })

  it('新建 store 尚未加载 records 时 flush 写出空数组且不告警', () => {
    const s = store()
    ;(s as unknown as { flush(): void }).flush()
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })
})
