/**
 * Web 控制台的跨模块共享类型。
 *
 * 拆分后路由、SSE、审计与会话模块处理的是同一批数据结构；集中定义在这里，
 * 各模块只做 `import type`，编译后全部擦除，因此不会引入运行时循环依赖。
 */

/** 一条审计记录：谁、从哪、做了什么、是否成功 */
export interface AuditEntry {
  time: string
  ip: string
  action: string
  detail: string
  success: boolean
}

/** aria2 任务 → 前端精简结构 */
export interface TaskSummary {
  gid: string
  status: string
  name: string
  totalLength: string
  completedLength: string
  downloadSpeed: string
}

/**
 * 服务端会话记录（D-14 改造）。
 *
 * 浏览器 Cookie 里只放签名后的 sessionId，令牌原文不落浏览器；服务端保留
 * 令牌副本用于每次请求重新解析 scopes（配置里的令牌被删除/改权限后立即生效）。
 */
export interface WebConsoleSessionRecord {
  id: string
  token: string
  tokenId: string | null
  scopes: string[]
  createdAt: number
  expiresAt: number
}

/** SSE 订阅者建连时携带的令牌、来源 IP 与会话 id，用于定期复检撤销 */
export interface SseClientMeta {
  token: string
  ip: string
  /** 仅 Cookie 会话有值：DELETE /api/session 后要能立刻关掉对应长连接 */
  sessionId?: string
}
