import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

vi.stubGlobal('localStorage', {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {}
})
vi.stubGlobal('window', {})

const { normalizeTrustedPluginPublishers } = await import('@/services/settingsService')
const { useSettingSchema } = await import('@/composables/useSettingSchema')
const { taskTimeService } = await import('@/services/taskTimeService')
const { parseMetalinkFiles } = await import('@/utils/metalinkFileList')
const { formatSpeed } = await import('@/utils/taskFormatters')
const { buildConnectionFailureMessage } = await import('@/shared/connectionDiagnostics')

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('coverage3: normalizeTrustedPluginPublishers null item', () => {
  it('null publisher entries are dropped and fall back to defaults', () => {
    const result = normalizeTrustedPluginPublishers([null as any, '   '])
    expect(result.length).toBeGreaterThan(0)
  })
})

describe('coverage3: setting schema string default fallback', () => {
  it('string field without default maps missing option to empty string', () => {
    const schema = { fields: [{ key: 'custom', aria2Key: 'custom-opt', type: 'string' }] } as never
    const form = reactive<Record<string, unknown>>({ custom: 'x' })
    const { applyOptions } = useSettingSchema(schema, form)
    applyOptions({} as never)
    expect(form.custom).toBe('')
  })
})

describe('coverage3: taskTimeService flush and complete fallbacks', () => {
  it('flush without a pending debounce still persists', () => {
    expect(() => taskTimeService.flush()).not.toThrow()
  })

  it('recordTaskComplete uses now when existing addTime is zero', () => {
    ;(taskTimeService as any).taskTimes.set('g1', { gid: 'g1', addTime: 0 })
    taskTimeService.recordTaskComplete('g1')
    const record = (taskTimeService as any).taskTimes.get('g1')
    expect(record.addTime).toBeGreaterThan(0)
    taskTimeService.flush()
  })
})

describe('coverage3: metalink single-quoted attributes', () => {
  it('parses names wrapped in single quotes', () => {
    const result = parseMetalinkFiles("<metalink><file name='single.bin'><url>http://example.com/f</url></file></metalink>")
    expect(result.files[0]!.name).toBe('single.bin')
  })
})

describe('coverage3: taskFormatters numeric speed', () => {
  it('accepts a number speed', () => {
    expect(formatSpeed(1234)).not.toContain('NaN')
  })

  it('accepts a string speed', () => {
    expect(formatSpeed('2048')).not.toContain('NaN')
  })
})

describe('coverage3: connection diagnostics non-Error', () => {
  it('string errors still trigger proxy hint for loopback hosts', () => {
    const message = buildConnectionFailureMessage({
      host: '127.0.0.1',
      error: 'Failed to fetch',
      baseMessage: 'base failure',
      proxyHint: 'try localhost'
    })
    expect(message).toContain('try localhost')
  })

  it('falsy errors fall back to empty string and keep the base message', () => {
    const message = buildConnectionFailureMessage({
      host: '127.0.0.1',
      error: null,
      baseMessage: 'base failure',
      proxyHint: 'try localhost'
    })
    expect(message).toBe('base failure')
  })
})
