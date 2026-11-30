import { describe, expect, it } from 'vitest'
import {
  buildClearSessionCookie,
  buildSessionCookie,
  isWeakConsoleToken,
  resolveAuthFromSettings,
  scopeAllows,
  verifySessionToken
} from './webConsoleAuth'

describe('webConsoleAuth coverage2', () => {
  it('isWeakConsoleToken 覆盖空值、短长度、全相同、常见弱值与短片段重复（38/41/43）', () => {
    expect(isWeakConsoleToken(undefined as unknown as string)).toBe(true)
    expect(isWeakConsoleToken('')).toBe(true)
    expect(isWeakConsoleToken('short')).toBe(true)
    expect(isWeakConsoleToken('aaaaaaaaaaaaaaaa')).toBe(true)
    expect(isWeakConsoleToken('passwordpassword')).toBe(true)
    expect(isWeakConsoleToken('ABCABCABCABCABCABC')).toBe(true)
    expect(isWeakConsoleToken('good-token-0123456789')).toBe(false)
  })

  it('resolveAuthFromSettings 跳过缺 token 的条目并匹配有效令牌', () => {
    const settings = {
      webConsole: {
        token: '',
        tokens: [
          { id: 'no-token' },
          { id: 'weak', token: 'aaaaaaaaaaaaaaaa', scopes: ['admin'] },
          { id: 'good', token: 'good-scoped-token-123456', scopes: ['tasks:read'] }
        ]
      }
    } as unknown as Parameters<typeof resolveAuthFromSettings>[0]
    expect(resolveAuthFromSettings(settings, 'good-scoped-token-123456')).toEqual({
      scopes: ['tasks:read'],
      tokenId: 'good'
    })
    expect(resolveAuthFromSettings(settings, 'nope')).toBeNull()
    expect(resolveAuthFromSettings({ webConsole: { token: 'master-token-0123456789' } } as never, 'master-token-0123456789')).toEqual({
      scopes: ['admin'],
      tokenId: null
    })
  })

  it('scopeAllows 处理空/缺失/admin 与特定 scope', () => {
    expect(scopeAllows(undefined, 'tasks:read')).toBe(false)
    expect(scopeAllows([], 'tasks:read')).toBe(false)
    expect(scopeAllows(['admin'], 'audit:read')).toBe(true)
    expect(scopeAllows(['tasks:read'], 'tasks:read')).toBe(true)
    expect(scopeAllows(['tasks:read'], 'tasks:write')).toBe(false)
  })

  it('Cookie 组装与签名验证：Secure/Max-Age/HMAC 不匹配', () => {
    const secret = Buffer.from('x'.repeat(32))
    const signature = buildSessionCookie('session-id', { secure: true })
    expect(signature).toContain('aria2web_session=session-id')
    expect(signature).toContain('Secure')
    expect(signature).toContain('HttpOnly')
    expect(signature).toContain('SameSite=Strict')
    expect(buildClearSessionCookie({ secure: false })).toContain('Max-Age=0')
    expect(verifySessionToken(secret, 'session-id', 'bad')).toBe(false)
  })
})
