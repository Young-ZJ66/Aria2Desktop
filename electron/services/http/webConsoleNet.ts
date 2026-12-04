/**
 * Web 控制台的网络小工具：时间文案与 IP 白名单匹配。
 *
 * 白名单（allowedIps）是安全边界，匹配只认精确 IP、`*` 与 IPv4 CIDR，
 * 不做任何 DNS 解析——否则请求方可以用域名绕开名单。抽成独立模块便于单独穷举测试。
 */

/** 审计/日志用的本地时间文案（与页面展示一致，24 小时制） */
export function nowTime(): string {
  return new Date().toLocaleString('zh-CN', { hour12: false })
}

/** IPv4-mapped IPv6（::ffff:a.b.c.d）以及裸 ::1 统一成 IPv4，否则白名单永远匹配不上 */
export function normalizeIp(ip: string): string {
  if (ip === '::1') return '127.0.0.1'
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

/** 点分十进制 IPv4 → 32 位整数；非法输入返回 null（调用方按不匹配处理） */
export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    value = (value * 256) + n
  }
  return value
}

/** 单条白名单规则是否命中：支持精确 IP、`*` 与 a.b.c.d/n 形式的 IPv4 CIDR */
export function ipMatchesRule(ip: string, rule: string): boolean {
  const normalized = normalizeIp(ip)
  const trimmed = rule.trim()
  if (!trimmed) return false
  if (trimmed === '*') return true
  if (trimmed === normalized) return true
  // localhost / ::1 与 127.0.0.1 统一成 IPv4 回环地址，避免同一个本机地址有三种写法
  if (trimmed === 'localhost' || trimmed === '::1') return normalized === '127.0.0.1'
  const [base, bitsRaw] = trimmed.split('/')
  const bits = Number(bitsRaw)
  if (base && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
    const baseInt = ipv4ToInt(base)
    const ipInt = ipv4ToInt(normalized)
    if (baseInt === null || ipInt === null) return false
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (baseInt & mask) === (ipInt & mask)
  }
  return false
}

const IPV4_PATTERN = /^(?:\d{1,3}\.){3}\d{1,3}$/

/**
 * 严格解析 allowedIps 配置。
 *
 * 这里必须在启动时校验而不是运行时静默跳过：像 `192.168.1.0/` 这种空位宽
 * 会被 Number('') 当成 0，等价于放行整个 0.0.0.0/0；写错一个字符就变成全网开放。
 * 主机名也不接受（运行时不解析 DNS，配置了也永远匹配不上，只会让用户误以为已放行）。
 */
export function parseAllowedIps(rules: readonly string[]): { rules: string[]; error?: string } {
  const parsed: string[] = []
  for (const raw of rules) {
    const rule = String(raw ?? '').trim()
    if (!rule) {
      return { rules: [], error: 'allowedIps 不能包含空规则' }
    }
    if (rule === '*') {
      parsed.push(rule)
      continue
    }
    if (rule === 'localhost' || rule === '::1') {
      parsed.push('127.0.0.1')
      continue
    }
    if (rule.includes(':')) {
      return { rules: [], error: `allowedIps 不支持 IPv6 地址或网段: ${rule}` }
    }
    const slash = rule.indexOf('/')
    if (slash !== -1) {
      if (slash === rule.length - 1 || rule.indexOf('/', slash + 1) !== -1) {
        return { rules: [], error: `allowedIps 的 CIDR 位宽不能为空: ${rule}` }
      }
      const base = rule.slice(0, slash)
      const bitsRaw = rule.slice(slash + 1)
      if (!IPV4_PATTERN.test(base) || ipv4ToInt(base) === null) {
        return { rules: [], error: `allowedIps 不是合法的 IPv4 地址: ${rule}` }
      }
      if (!/^\d{1,2}$/.test(bitsRaw) || Number(bitsRaw) < 0 || Number(bitsRaw) > 32) {
        return { rules: [], error: `allowedIps 的 CIDR 位宽必须在 0-32 之间: ${rule}` }
      }
      parsed.push(rule)
      continue
    }
    if (!IPV4_PATTERN.test(rule) || ipv4ToInt(rule) === null) {
      return { rules: [], error: `allowedIps 只支持 IPv4 地址、localhost 或 *（不支持主机名）: ${rule}` }
    }
    parsed.push(rule)
  }
  return { rules: parsed }
}

/** Host 头里的主机名（去掉端口与 IPv6 方括号）；畸形 Host 返回 null */
export function hostHeaderHostname(value: string): string | null {
  const raw = String(value || '').trim()
  if (!raw || /[\s/\\]/.test(raw)) return null
  try {
    const parsed = new URL('http://' + raw)
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  } catch {
    return null
  }
}

/** 是否为本机回环主机名（用于 loopback 监听时的 Host 校验） */
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

/**
 * TCP 对端地址是否为本机回环：只认 127.0.0.0/8 与 ::1（含 IPv4-mapped 写法），不做主机名解析。
 * 用于决定能否采信反向代理的转发头。
 */
export function isLoopbackAddress(ip: string): boolean {
  const normalized = normalizeIp(String(ip || ''))
  return normalized.startsWith('127.') || normalized === '::1'
}

/**
 * origin/referer 与 Host 是否同源。
 *
 * Host 头不带协议：没有显式端口时只能确认主机名相同（浏览器对 http/https 默认端口
 * 都不会写进 Origin 的 port）；Host 带端口时必须与 Origin 的实际端口一致，
 * 避免 http://host:8080 这类非默认端口被误判成同源。
 */
export function isSameOrigin(value: string, hostHeader: string): boolean {
  try {
    const origin = new URL(value)
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
    const target = new URL('http://' + hostHeader)
    if (origin.hostname.toLowerCase() !== target.hostname.toLowerCase()) return false
    if (!target.port) return origin.port === ''
    const defaultPort = origin.protocol === 'https:' ? '443' : '80'
    return (origin.port || defaultPort) === target.port
  } catch {
    return false
  }
}
