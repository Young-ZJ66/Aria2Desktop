/**
 * SSE 状态推送（GET /api/events）。
 *
 * 为什么用 SSE 而不是 WebSocket：控制台只需要服务端单向推状态，SSE 走普通 HTTP，
 * 反向代理/移动浏览器兼容性更好，令牌还能走 Authorization 头而不是 URL 参数。
 *
 * 三条约束都在这里实现：
 * - 连接数上限：每个连接每帧都要算一次状态，误开一堆标签页会拖垮 aria2；
 * - 定期复检令牌：长连接建好后不再走 handle() 的鉴权，撤销令牌后必须主动断开；
 * - 无变化不重发：状态没变就不写帧，但心跳注释照发，防止中间设备掐掉静默连接。
 */
import type http from 'node:http'
import { getSettingsFresh } from '../../utils/settingsAccessor'
import { resolveAuthFromSettings, scopeAllows } from '../../utils/webConsoleAuth'
import type { SseClientMeta } from './webConsoleTypes'

/** SSE 状态推送节拍：有订阅者时按此间隔重算一帧，无变化不发送 */
const SSE_TICK_MS = 2000
/** 心跳注释行：防止中间设备把长时间静默的连接掐掉 */
const SSE_HEARTBEAT_MS = 25_000
/** 同时订阅的 SSE 连接上限：每个连接每秒都会拿到一帧，防止误开一堆标签页拖垮 aria2 */
const MAX_SSE_CLIENTS = 8
/** SSE 连接的令牌复检间隔：令牌被撤销/删除后最迟这么久断开推送 */
const SSE_AUTH_CHECK_MS = 30_000
/** 单个 SSE 连接允许积压的响应字节数；慢客户端超过这个阈值直接断开，禁止无限缓冲 */
export const MAX_SSE_BUFFER_BYTES = 1024 * 1024

/**
 * SSE 模块需要的宿主状态。
 *
 * 字段仍挂在 WebConsoleServer 实例上（单测会直接读写 sseClients / sseTimer /
 * sseLastBeat / sseLastAuthCheck），因此按结构取用实例而不是另建状态对象。
 */
export interface SseHost {
  /** /api/events 的订阅者（SSE 长连接）→ 建连时的令牌与来源 IP，用于定期复检撤销 */
  sseClients: Map<http.ServerResponse, SseClientMeta>
  sseTimer: ReturnType<typeof setInterval> | null
  sseLastBeat: number
  /** 上次复检 SSE 令牌的时间（节流用） */
  sseLastAuthCheck: number
  /** 上一帧推送内容，用于抑制无变化的重发 */
  sseLastPayload: string
  sendJson(res: http.ServerResponse, status: number, body: unknown): void
  record(ip: string, action: string, detail: string, success: boolean): void
  /** 与 /api/status 同源的状态快照 */
  buildStatusPayload(): Promise<Record<string, unknown>>
  /** 会话是否仍有效（每帧检查，DELETE /api/session 后立刻断开对应长连接） */
  isSessionActive(sessionId: string): boolean
}

/**
 * 建立 SSE 长连接（GET /api/events）。
 *
 * 令牌走 Authorization 头而不是 URL 参数：EventSource 无法自定义头，
 * 所以页面侧用 fetch + ReadableStream 消费，避免令牌进入访问日志与浏览器历史。
 */
export function attachSseStream(
  host: SseHost,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  token: string,
  ip: string,
  sessionId?: string
): void {
  if (host.sseClients.size >= MAX_SSE_CLIENTS) {
    host.sendJson(res, 503, { ok: false, error: 'too_many_streams' })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    // 反向代理默认会缓冲响应，显式关闭，否则事件要攒够一块才下发
    'X-Accel-Buffering': 'no'
  })
  res.write('retry: 3000\n\n')
  host.sseClients.set(res, { token, ip, ...(sessionId ? { sessionId } : {}) })
  const drop = () => {
    host.sseClients.delete(res)
    stopSseTimer(host)
  }
  req.on('close', drop)
  res.on('close', drop)
  ensureSseTimer(host)
  // 新订阅者立即给一帧，不必等下一个节拍
  host.sseLastPayload = ''
  void pushSseStatusFrame(host)
}

export function ensureSseTimer(host: SseHost): void {
  if (host.sseTimer) return
  host.sseLastBeat = Date.now()
  host.sseTimer = setInterval(() => { void pushSseStatusFrame(host) }, SSE_TICK_MS)
  // 不阻止进程退出；真正退出前由 stop() 清理
  host.sseTimer.unref?.()
}

export function stopSseTimer(host: SseHost): void {
  if (host.sseClients.size > 0 || !host.sseTimer) return
  clearInterval(host.sseTimer)
  host.sseTimer = null
  host.sseLastPayload = ''
}

/** 计算一帧状态推给所有订阅者；与上一帧完全相同则跳过（心跳照发） */
export async function pushSseStatusFrame(host: SseHost): Promise<void> {
  if (host.sseClients.size === 0) {
    stopSseTimer(host)
    return
  }
  // 会话吊销检查必须每帧做：Cookie 会话被 DELETE 后最多 2 秒就要断开，
  // 不能等 30 秒的令牌复检节流（Bearer 客户端没有 sessionId，跳过）。
  for (const [client, meta] of host.sseClients) {
    if (!meta.sessionId || host.isSessionActive(meta.sessionId)) continue
    host.sseClients.delete(client)
    try {
      client.write('event: unauthorized\ndata: {"ok":false,"error":"session_revoked"}\n\n')
      client.end()
    } catch {
      // 连接已断开，忽略
    }
    host.record(meta.ip, 'auth', 'SSE 会话已退出，连接已断开', false)
  }
  recheckSseAuth(host)
  if (host.sseClients.size === 0) return
  if (Date.now() - host.sseLastBeat >= SSE_HEARTBEAT_MS) {
    host.sseLastBeat = Date.now()
    writeSseChunk(host, ': ping\n\n')
  }
  let frame: string
  try {
    frame = 'event: status\ndata: ' + JSON.stringify(await host.buildStatusPayload()) + '\n\n'
  } catch (error) {
    // aria2 短暂不可用时发一条 error 事件，页面据此切到离线快照提示
    const message = error instanceof Error ? error.message : String(error)
    const errorFrame = 'event: error\ndata: ' + JSON.stringify({ ok: false, error: message }) + '\n\n'
    if (host.sseLastPayload === errorFrame) return
    host.sseLastPayload = errorFrame
    writeSseChunk(host, errorFrame)
    return
  }
  if (frame === host.sseLastPayload) return
  host.sseLastPayload = frame
  writeSseChunk(host, frame)
}

export function writeSseChunk(host: SseHost, chunk: string): void {
  for (const [client, meta] of host.sseClients) {
    try {
      const flushed = client.write(chunk)
      // write() 返回 false 只表示内核缓冲已满，真正危险的是应用层 writableLength 持续增长；
      // 超过阈值说明客户端长期不读，继续写只会把主进程内存吃光，直接断开。
      const buffered = Number(client.writableLength || 0)
      if (buffered > MAX_SSE_BUFFER_BYTES || (!flushed && buffered > MAX_SSE_BUFFER_BYTES / 2)) {
        host.sseClients.delete(client)
        try {
          client.end()
        } catch {
          // 连接已断开，忽略
        }
        host.record(meta.ip, 'error', 'SSE 客户端写入积压，连接已断开', false)
      }
    } catch {
      host.sseClients.delete(client)
    }
  }
  stopSseTimer(host)
}

/** DELETE /api/session 后立刻关闭该会话的推送连接（不必等下一帧） */
export function closeSseStreamsBySession(host: SseHost, sessionId: string): void {
  if (!sessionId) return
  for (const [client, meta] of host.sseClients) {
    if (meta.sessionId !== sessionId) continue
    host.sseClients.delete(client)
    try {
      client.write('event: unauthorized\ndata: {"ok":false,"error":"session_revoked"}\n\n')
      client.end()
    } catch {
      // 连接已断开，忽略
    }
    host.record(meta.ip, 'auth', 'SSE 会话已退出，连接已断开', false)
  }
  stopSseTimer(host)
}

/**
 * 定期复检 SSE 订阅者携带的令牌。
 *
 * 长连接建好之后不会再走 handle() 的鉴权，令牌若被撤销（主令牌改掉或副令牌删除），
 * 已建立的推送会一直活着。这里每隔 SSE_AUTH_CHECK_MS 重新解析一次令牌，
 * 失效的订阅者先收到 event: unauthorized，再被断开。
 */
export function recheckSseAuth(host: SseHost): void {
  const now = Date.now()
  if (now - host.sseLastAuthCheck < SSE_AUTH_CHECK_MS) return
  host.sseLastAuthCheck = now
  if (host.sseClients.size === 0) return
  const settings = getSettingsFresh()
  for (const [client, meta] of host.sseClients) {
    const auth = resolveAuthFromSettings(settings, meta.token)
    if (auth && scopeAllows(auth.scopes, 'tasks:read') && (!meta.sessionId || host.isSessionActive(meta.sessionId))) continue
    host.sseClients.delete(client)
    try {
      client.write('event: unauthorized\ndata: {"ok":false,"error":"token_revoked"}\n\n')
      client.end()
    } catch {
      // 连接已断开，忽略
    }
    host.record(meta.ip, 'auth', 'SSE 令牌已失效，连接已断开', false)
  }
  stopSseTimer(host)
}

/** 停止服务时主动断开 SSE（否则 server.close() 会一直等这些长连接） */
export function closeSseStreams(host: SseHost): void {
  if (host.sseTimer) {
    clearInterval(host.sseTimer)
    host.sseTimer = null
  }
  for (const client of host.sseClients.keys()) {
    try {
      client.end()
    } catch {
      // 连接已断开，忽略
    }
  }
  host.sseClients.clear()
  host.sseLastPayload = ''
}
