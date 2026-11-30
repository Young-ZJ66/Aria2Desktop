import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CSP_POLICY } from './cspPolicy'

/**
 * 两处下发点（index.html 的 meta / WindowController 的响应头）必须完全一致：
 * 生产页面走 file://，响应头不生效，真正生效的是 meta；开发态反过来。
 * 只要两边漂移，就有一侧静默失去策略——这正是这条测试要防的事。
 */
describe('CSP 策略一致性', () => {
  it('index.html 的 meta 与主进程注入的策略完全一致', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')
    const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)
    expect(match).not.toBeNull()
    expect(match?.[1]).toBe(CSP_POLICY)
  })

  it('策略不放开脚本执行面', () => {
    expect(CSP_POLICY).toContain("script-src 'self'")
    expect(CSP_POLICY).not.toContain('unsafe-eval')
    expect(CSP_POLICY).not.toContain('unsafe-inline;')
    expect(CSP_POLICY).toContain("object-src 'none'")
    expect(CSP_POLICY).toContain("base-uri 'self'")
  })
})
