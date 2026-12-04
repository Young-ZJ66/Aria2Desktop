/**
 * 审计日志：内存环形保留 + 防抖落盘。
 *
 * 为什么落盘要防抖：页面每次操作都会记一条，直接同步写盘会把磁盘 IO 塞进请求路径。
 * 为什么先写 .tmp 再 rename：进程被杀时不会留下半截 JSON，否则下次启动读到坏文件会静默丢历史。
 */
import fs from 'node:fs'
import * as path from 'node:path'
import { app } from 'electron'
import logger from 'electron-log'
import { normalizeIp, nowTime } from './webConsoleNet'
import type { AuditEntry } from './webConsoleTypes'

/** 内存里最多保留的审计条数：够页面显示最近 100 条，又不至于无限涨 */
const MAX_AUDIT = 500
/** 单条 detail 上限：下载地址/错误文本可能很长，不能无限占内存与磁盘 */
export const AUDIT_DETAIL_MAX_BYTES = 2048
/** 整份审计日志上限：环形条数之外再加字节上限，避免 500 条超长 detail 撑爆内存 */
export const AUDIT_TOTAL_MAX_BYTES = 256 * 1024
/** 审计日志落盘文件名：放在 userData 下，重启后仍能看到历史操作 */
const AUDIT_FILE_NAME = 'web-console-audit.json'
/** 审计落盘防抖：连续操作合并成一次写入，避免每个请求都碰磁盘 */
const AUDIT_FLUSH_DELAY_MS = 1000

/**
 * 按 UTF-8 字节数截断，不拆开多字节字符：从上限所在字节回退到字符边界
 * （UTF-8 的后续字节形如 10xxxxxx，首字节的最高两位一定是 11）。一次性编码后只做一次回退。
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.min(maxBytes, bytes.length)
  while (end > 0 && (bytes[end] & 0xC0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/** HTTP(S) URL 去掉 userinfo、query 与 hash；magnet 等其它 URI 只保留 scheme */
export function sanitizeAuditUri(value: string): string {
  return String(value).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, (token) => {
    try {
      const parsed = new URL(token)
      parsed.username = ''
      parsed.password = ''
      parsed.search = ''
      parsed.hash = ''
      return parsed.toString()
    } catch {
      return token.replace(/\/\/[^@/]*@/, '//')
    }
  }).replace(/\bmagnet:\?[^\s<>"']+/gi, 'magnet:')
}

/**
 * 预裁剪上限（字符数）：输出最多 AUDIT_DETAIL_MAX_BYTES 字节，而每个字符至少占 1 字节，
 * 比这长得多的输入后半段注定一个字也留不下。先裁剪再做正则与逐字符清洗：
 * 请求体上限内的 1 MB 级明细不该在主进程里同步清洗上几秒。
 */
const AUDIT_DETAIL_INPUT_MAX_CHARS = AUDIT_DETAIL_MAX_BYTES * 4

/** 审计 detail 去掉控制字符（防止伪造多行日志）、URI 敏感参数，并按字节截断 */
export function sanitizeAuditDetail(detail: string): string {
  const cleaned = Array.from(sanitizeAuditUri(String(detail).slice(0, AUDIT_DETAIL_INPUT_MAX_CHARS)))
    .map((char) => {
      const code = char.charCodeAt(0)
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : char
    })
    .join('')
  return truncateUtf8(cleaned, AUDIT_DETAIL_MAX_BYTES)
}

function auditEntryBytes(entry: AuditEntry): number {
  return Buffer.byteLength(entry.time, 'utf8') + Buffer.byteLength(entry.ip, 'utf8') +
    Buffer.byteLength(entry.action, 'utf8') + Buffer.byteLength(entry.detail, 'utf8')
}

/**
 * 审计模块需要的宿主状态。
 *
 * 这些字段仍直接挂在 WebConsoleServer 实例上（单测会直接读写 auditLog / auditFlushTimer），
 * 所以模块按结构取用实例，而不另建一份状态对象——否则测试对实例字段的读写会失效。
 */
export interface AuditHost {
  auditLog: AuditEntry[]
  /** 审计日志是否已尝试从磁盘载入 */
  auditLoaded: boolean
  /** 审计落盘防抖定时器 */
  auditFlushTimer: ReturnType<typeof setTimeout> | null
}

/** 记一条审计：内存裁剪到上限后安排一次防抖落盘 */
export function recordAudit(host: AuditHost, ip: string, action: string, detail: string, success: boolean): void {
  loadAuditLog(host)
  host.auditLog.push({
    time: nowTime(),
    ip: normalizeIp(ip),
    action: truncateUtf8(String(action), 128),
    detail: sanitizeAuditDetail(detail),
    success
  })
  if (host.auditLog.length > MAX_AUDIT) host.auditLog.splice(0, host.auditLog.length - MAX_AUDIT)
  // 字节上限优先裁最旧的：页面只显示最近 100 条，旧记录价值最低
  let total = host.auditLog.reduce((sum, entry) => sum + auditEntryBytes(entry), 0)
  while (host.auditLog.length > 0 && total > AUDIT_TOTAL_MAX_BYTES) {
    const removed = host.auditLog.shift()
    if (!removed) break
    total -= auditEntryBytes(removed)
  }
  scheduleAuditFlush(host)
}

/**
 * 审计文件路径。
 *
 * 未打包 / 单测环境下 app.getPath('userData') 可能退化成当前工作目录，
 * 此时直接放弃持久化，避免把运行时审计写进源码仓库。
 */
function resolveAuditFile(): string | null {
  try {
    const userData = app.getPath('userData')
    if (!userData) return null
    if (path.resolve(userData) === path.resolve(process.cwd())) return null
    return path.join(userData, AUDIT_FILE_NAME)
  } catch {
    return null
  }
}

/** 首次访问审计时从磁盘载入历史记录（失败按空日志处理，不影响功能） */
export function loadAuditLog(host: AuditHost): void {
  if (host.auditLoaded) return
  host.auditLoaded = true
  const file = resolveAuditFile()
  if (!file) return
  try {
    if (!fs.existsSync(file)) return
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return
    const entries: AuditEntry[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const row = item as Partial<AuditEntry>
      if (typeof row.time !== 'string' || typeof row.ip !== 'string') continue
      if (typeof row.action !== 'string' || typeof row.detail !== 'string') continue
      entries.push({
        time: row.time,
        ip: truncateUtf8(row.ip, 128),
        action: truncateUtf8(row.action, 128),
        detail: sanitizeAuditDetail(row.detail),
        success: row.success === true
      })
    }
    host.auditLog = entries.slice(-MAX_AUDIT)
    let total = host.auditLog.reduce((sum, entry) => sum + auditEntryBytes(entry), 0)
    while (host.auditLog.length > 0 && total > AUDIT_TOTAL_MAX_BYTES) {
      const removed = host.auditLog.shift()
      if (!removed) break
      total -= auditEntryBytes(removed)
    }
  } catch (error) {
    logger.warn('[WebConsole] 读取审计日志失败，按空日志处理:', error)
  }
}

/** 安排一次防抖写盘：已排队则不重复排队 */
export function scheduleAuditFlush(host: AuditHost): void {
  if (host.auditFlushTimer) return
  host.auditFlushTimer = setTimeout(() => {
    host.auditFlushTimer = null
    flushAuditLog(host)
  }, AUDIT_FLUSH_DELAY_MS)
  host.auditFlushTimer.unref?.()
}

/** 立即把审计日志写盘（先写临时文件再 rename，避免半截文件） */
export function flushAuditLog(host: AuditHost): void {
  // 尚未从磁盘载入时内存里是空数组，它不代表磁盘上没有历史：此时不写盘，
  // 否则一次 apply()/stop() 就把之前的全部审计记录覆盖成 []。
  if (!host.auditLoaded) return
  if (host.auditFlushTimer) {
    clearTimeout(host.auditFlushTimer)
    host.auditFlushTimer = null
  }
  const file = resolveAuditFile()
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(host.auditLog.slice(-MAX_AUDIT)), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch (error) {
    logger.warn('[WebConsole] 写入审计日志失败:', error)
  }
}
