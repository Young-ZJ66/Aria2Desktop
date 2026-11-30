/**
 * Web 控制台的限流器：登录失败退避与 API 令牌桶。
 *
 * 只保存在内存里、按进程生命周期重置：Web 控制台是可选的本机服务，
 * 引入持久化限流状态反而会让重启成为绕过锁定的手段（重启后本来就允许重试）。
 */

export interface LoginLimitResult {
  allowed: boolean
  /** 还需要等待多少毫秒才允许再次尝试 */
  retryAfterMs: number
}

interface LoginState {
  failures: number[]
  lockUntil: number
  lockLevel: number
}

/** 普通令牌登录：15 分钟滑动窗口内最多失败 5 次，随后指数退避锁定 */
export class LoginLimiter {
  private readonly states = new Map<string, LoginState>()
  constructor(
    private readonly windowMs = 15 * 60 * 1000,
    private readonly maxFailures = 5,
    private readonly baseLockMs = 60 * 1000,
    private readonly maxLockMs = 15 * 60 * 1000
  ) {}

  check(ip: string, now = Date.now()): LoginLimitResult {
    const state = this.states.get(ip)
    if (!state) return { allowed: true, retryAfterMs: 0 }
    if (state.lockUntil > now) return { allowed: false, retryAfterMs: state.lockUntil - now }
    if (state.lockUntil > 0) {
      // 锁定到期：失败窗口清零，保留 lockLevel 让连续触发锁定的人越等越久
      state.lockUntil = 0
      state.failures = []
    }
    return { allowed: true, retryAfterMs: 0 }
  }

  recordFailure(ip: string, now = Date.now()): void {
    this.prune(now)
    let state = this.states.get(ip)
    if (!state) {
      state = { failures: [], lockUntil: 0, lockLevel: 0 }
      this.states.set(ip, state)
    }
    state.failures = state.failures.filter(time => now - time < this.windowMs)
    state.failures.push(now)
    if (state.failures.length >= this.maxFailures) {
      state.lockLevel += 1
      const lock = Math.min(this.baseLockMs * 2 ** (state.lockLevel - 1), this.maxLockMs)
      state.lockUntil = now + lock
      state.failures = []
    }
  }

  recordSuccess(ip: string): void {
    this.states.delete(ip)
  }

  clear(): void {
    this.states.clear()
  }

  private prune(now: number): void {
    if (this.states.size < 10_000) return
    for (const [key, state] of this.states) {
      if (state.lockUntil <= now && state.failures.every(time => now - time >= this.windowMs)) {
        this.states.delete(key)
      }
    }
  }
}

export interface TokenBucketOptions {
  capacity: number
  refillPerSecond: number
}

interface BucketState {
  tokens: number
  updatedAt: number
}

export interface RateLimitResult {
  allowed: boolean
  retryAfterMs: number
}

/** 令牌桶：容量控制突发，refillPerSecond 控制长期平均速率 */
export class TokenBucketLimiter {
  private readonly buckets = new Map<string, BucketState>()

  consume(key: string, options: TokenBucketOptions, now = Date.now()): RateLimitResult {
    const capacity = options.capacity
    const refill = options.refillPerSecond
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { tokens: capacity, updatedAt: now }
      this.buckets.set(key, bucket)
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAt)
      bucket.tokens = Math.min(capacity, bucket.tokens + (elapsed / 1000) * refill)
      bucket.updatedAt = now
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return { allowed: true, retryAfterMs: 0 }
    }
    const retryAfterMs = refill > 0 ? Math.ceil((1 - bucket.tokens) / refill * 1000) : 60_000
    return { allowed: false, retryAfterMs }
  }

  clear(): void {
    this.buckets.clear()
  }

  get size(): number {
    return this.buckets.size
  }
}
