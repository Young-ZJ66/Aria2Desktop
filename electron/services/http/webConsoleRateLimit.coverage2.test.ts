import { describe, expect, it } from 'vitest'
import { LoginLimiter, TokenBucketLimiter } from './webConsoleRateLimit'

describe('webConsoleRateLimit coverage2', () => {
  it('登录失败达到阈值后锁定并指数退避，成功后解除', () => {
    const limiter = new LoginLimiter(1000, 3, 1000, 8000)
    expect(limiter.check('1.1.1.1', 0)).toEqual({ allowed: true, retryAfterMs: 0 })
    limiter.recordFailure('1.1.1.1', 0)
    limiter.recordFailure('1.1.1.1', 10)
    limiter.recordFailure('1.1.1.1', 20)
    const first = limiter.check('1.1.1.1', 30)
    expect(first.allowed).toBe(false)
    expect(first.retryAfterMs).toBeGreaterThan(0)
    // 锁定到期后允许重试，但等级保留，下一次锁定时间更长
    expect(limiter.check('1.1.1.1', 5000).allowed).toBe(true)
    limiter.recordFailure('1.1.1.1', 5001)
    limiter.recordFailure('1.1.1.1', 5002)
    limiter.recordFailure('1.1.1.1', 5003)
    const second = limiter.check('1.1.1.1', 5004)
    expect(second.retryAfterMs).toBeGreaterThan(first.retryAfterMs * 1.5)
    limiter.recordSuccess('1.1.1.1')
    expect(limiter.check('1.1.1.1', 5005).allowed).toBe(true)
  })

  it('prune 在状态超过 1 万条时清理过期记录，保留锁定/近期失败记录（68-73）', () => {
    const limiter = new LoginLimiter(15 * 60 * 1000, 5, 60 * 1000, 15 * 60 * 1000)
    for (let i = 0; i < 9999; i += 1) limiter.recordFailure('old-' + i, 0)
    // 锁定中的状态：lockUntil 在未来，不能被 prune 删除
    for (let i = 0; i < 5; i += 1) limiter.recordFailure('locked', 500000)
    // 窗口内仍有失败的状态：不能删除
    limiter.recordFailure('recent', 500001)
    const statesSize = () => (limiter as unknown as { states: Map<string, unknown> }).states.size
    expect(statesSize()).toBeGreaterThanOrEqual(10000)
    limiter.recordFailure('trigger', 900001)
    // old-* 全部过期被清掉；locked 的锁已过期也被清掉；recent 仍在窗口内保留
    expect(statesSize()).toBe(2)
    expect(limiter.check('recent', 900002).allowed).toBe(true)
    expect(limiter.check('locked', 900002).allowed).toBe(true)
    limiter.clear()
    expect(statesSize()).toBe(0)
  })

  it('令牌桶耗尽后按 refill 恢复；refill=0 时 retryAfter 固定 60 秒（112）', () => {
    const limiter = new TokenBucketLimiter()
    expect(limiter.consume('k', { capacity: 1, refillPerSecond: 1 }, 0)).toEqual({ allowed: true, retryAfterMs: 0 })
    const blocked = limiter.consume('k', { capacity: 1, refillPerSecond: 1 }, 0)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterMs).toBe(1000)
    expect(limiter.consume('k', { capacity: 1, refillPerSecond: 1 }, 1500).allowed).toBe(true)

    const frozen = limiter.consume('zero', { capacity: 0, refillPerSecond: 0 }, 0)
    expect(frozen).toEqual({ allowed: false, retryAfterMs: 60000 })
    expect(limiter.size).toBe(2)
    limiter.clear()
    expect(limiter.size).toBe(0)
  })
})
