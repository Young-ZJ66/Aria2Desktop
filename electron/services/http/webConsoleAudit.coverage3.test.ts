import { describe, expect, it, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  fileJson: '[]',
  shifts: 0,
  warns: [] as unknown[][]
}))

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? '/tmp/audit-cov3' : process.cwd())
  }
}))
vi.mock('electron-log', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => {
      h.warns.push(args)
    },
    error: vi.fn()
  }
}))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const existsSync = () => true
  const readFileSync = () => h.fileJson
  return { ...actual, default: { ...actual, existsSync, readFileSync }, existsSync, readFileSync }
})

const { loadAuditLog } = await import('./webConsoleAudit')

beforeEach(() => {
  h.shifts = 0
  h.warns = []
  h.fileJson = JSON.stringify([
    { time: '2026-01-01T00:00:00Z', ip: '1.2.3.4', action: 'add', detail: 'demo', success: true }
  ])
})

describe('webConsoleAudit coverage3', () => {
  it('载入审计时总量超限且 shift 返回空值则停止裁剪（144 的 break 分支）', () => {
    let assigned: unknown = null
    const arrayLike = {
      length: 1,
      reduce: () => 1024 * 1024,
      shift: () => {
        h.shifts += 1
        return undefined
      }
    }
    const host = {
      auditLoaded: false,
      auditFlushTimer: null,
      get auditLog() {
        return arrayLike
      },
      set auditLog(value: unknown) {
        assigned = value
      }
    }

    expect(() => loadAuditLog(host as never)).not.toThrow()
    expect(Array.isArray(assigned)).toBe(true)
    expect((assigned as unknown[]).length).toBe(1)
    expect(h.shifts).toBe(1)
    expect(h.warns).toHaveLength(0)
  })
})
