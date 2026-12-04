import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const h = vi.hoisted(() => ({
  userData: '',
  warn: vi.fn()
}))
vi.mock('electron', () => ({ app: { getPath: (name: string) => (name === 'userData' ? h.userData : process.cwd()) } }))
vi.mock('electron-log', () => ({ default: { debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() } }))

const { AUDIT_TOTAL_MAX_BYTES, flushAuditLog, loadAuditLog, recordAudit, sanitizeAuditDetail, sanitizeAuditUri, truncateUtf8 } = await import('./webConsoleAudit')

type Host = {
  auditLog: { time: string; ip: string; action: string; detail: string; success: boolean }[]
  auditLoaded: boolean
  auditFlushTimer: ReturnType<typeof setTimeout> | null
}

function makeHost(overrides: Partial<Host> = {}): Host {
  return { auditLog: [], auditLoaded: true, auditFlushTimer: null, ...overrides }
}

describe('webConsoleAudit coverage2', () => {
  let tmpDir = ''
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-audit-cov2-'))
    h.userData = tmpDir
    h.warn.mockReset()
  })
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('sanitizeAuditUri 去掉 userinfo/query/hash，magnet 只留 scheme', () => {
    expect(sanitizeAuditUri('https://user:pass@example.com/a/b?token=1#frag')).toBe('https://example.com/a/b')
    expect(sanitizeAuditUri('magnet:?xt=urn:btih:abc&dn=name')).toBe('magnet:')
  })

  it('sanitizeAuditUri 对无法解析的 URL 走 fallback，仍去掉 userinfo（43）', () => {
    expect(sanitizeAuditUri('see http://[bad@ now')).toBe('see http:// now')
  })

  it('sanitizeAuditDetail 把控制字符替换为空格并按 UTF-8 字节截断', () => {
    expect(sanitizeAuditDetail('a\nb\u0000c\u007fd')).toBe('a b c d')
    const long = '好'.repeat(1000)
    const truncated = sanitizeAuditDetail(long)
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(2048)
    expect(truncated.endsWith('好')).toBe(true)
  })

  it('recordAudit 超过总字节上限时裁掉最旧记录（91-95）', () => {
    const host = makeHost()
    const detail = 'x'.repeat(2048)
    for (let i = 0; i < 200; i += 1) recordAudit(host, '127.0.0.1', 'add', detail, true)
    expect(host.auditLog.length).toBeLessThan(200)
    const total = host.auditLog.reduce(
      (sum, entry) =>
        sum + Buffer.byteLength(entry.time) + Buffer.byteLength(entry.ip) + Buffer.byteLength(entry.action) + Buffer.byteLength(entry.detail),
      0
    )
    expect(total).toBeLessThanOrEqual(AUDIT_TOTAL_MAX_BYTES)
    expect(host.auditLog[host.auditLog.length - 1].detail).toBe(detail)
  })

  it('recordAudit 在 shift 返回空时安全退出（93）', () => {
    const arrayLike = {
      length: 1,
      0: { time: 't', ip: '1.1.1.1', action: 'a', detail: 'd', success: true },
      push: vi.fn(),
      splice: vi.fn(),
      reduce: () => AUDIT_TOTAL_MAX_BYTES + 1,
      shift: vi.fn(() => undefined)
    }
    const host = makeHost({ auditLog: arrayLike as never })
    expect(() => recordAudit(host, '127.0.0.1', 'add', 'x', true)).not.toThrow()
    expect(arrayLike.shift).toHaveBeenCalledTimes(1)
  })

  it('loadAuditLog 载入超过总字节上限的历史时裁掉最旧记录（143-145）', () => {
    const entries = Array.from({ length: 300 }, (_, i) => ({
      time: '2026-01-01 00:00:00',
      ip: '127.0.0.1',
      action: 'add',
      detail: String(i) + ':' + 'y'.repeat(2000),
      success: true
    }))
    fs.writeFileSync(path.join(tmpDir, 'web-console-audit.json'), JSON.stringify(entries))
    const host = makeHost({ auditLoaded: false })
    loadAuditLog(host)
    expect(host.auditLog.length).toBeLessThan(300)
    const total = host.auditLog.reduce(
      (sum, entry) =>
        sum + Buffer.byteLength(entry.time) + Buffer.byteLength(entry.ip) + Buffer.byteLength(entry.action) + Buffer.byteLength(entry.detail),
      0
    )
    expect(total).toBeLessThanOrEqual(AUDIT_TOTAL_MAX_BYTES)
    expect(host.auditLog[host.auditLog.length - 1].detail.endsWith('y'.repeat(10))).toBe(true)
  })

  it('truncateUtf8 按 UTF-8 字节截断，不拆开多字节字符', () => {
    expect(truncateUtf8('short', 100)).toBe('short')
    expect(truncateUtf8('abcd', 3)).toBe('abc')
    // 「好」3 字节、😀 4 字节：上限落在字符中间时整个字符一起让出
    expect(truncateUtf8('a好b', 2)).toBe('a')
    expect(truncateUtf8('a好b', 4)).toBe('a好')
    expect(truncateUtf8('a😀b', 3)).toBe('a')
    expect(truncateUtf8('a😀b', 5)).toBe('a😀')
    expect(truncateUtf8('好'.repeat(10), 7)).toBe('好好')
  })

  it('sanitizeAuditDetail 对 1 MB 级输入也能及时返回，结果仍受字节上限约束', () => {
    // 旧实现的截断从末尾逐字符回退、每步重算整段字节数：这个规模（约 1 MB 的 CJK 文本，
    // 恰是请求体上限内能出现的最大明细）要算好几秒，测试会先超时
    const result = sanitizeAuditDetail('好'.repeat(350_000))
    expect(Buffer.byteLength(result, 'utf8')).toBe(2046)
    expect(result).toBe('好'.repeat(682))
    expect(sanitizeAuditDetail('a好'.repeat(100_000))).toBe('a好'.repeat(512))
    // 4 字节 emoji 以代理对存储：裁剪不能留下半个代理对
    expect(sanitizeAuditDetail('😀'.repeat(60_000))).toBe('😀'.repeat(512))
  })

  it('flushAuditLog 在审计尚未载入时不写盘，不用空数组覆盖磁盘上的历史', () => {
    const file = path.join(tmpDir, 'web-console-audit.json')
    const history = [{ time: '2026-01-01 00:00:00', ip: '1.2.3.4', action: 'add', detail: 'old', success: true }]
    fs.writeFileSync(file, JSON.stringify(history))
    const host = makeHost({ auditLoaded: false })
    flushAuditLog(host)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(history)
    // 载入之后的落盘照常工作，磁盘历史一条不少
    loadAuditLog(host)
    host.auditLog.push({ time: '2026-01-02 00:00:00', ip: '127.0.0.1', action: 'add', detail: 'new', success: true })
    flushAuditLog(host)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toHaveLength(2)
  })
})
