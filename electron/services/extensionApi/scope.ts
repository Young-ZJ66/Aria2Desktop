/**
 * scope 闸门：RPC 密钥路径（scopes === null）视为全权，token 路径按 scope 判定。
 *
 * 放在独立模块是因为它被路由层与 MCP 层共用，而这两层对"缺权限"的响应必须完全一致
 * （403 + insufficient_scope）；任何一层自己抄一份判定，迟早会出现只读 token 能删任务的漏口。
 */
import type http from 'node:http'
import type { ScopedLogger } from '../../utils/logger'
import { hasExtensionScope, type ExtensionRequestAuth, type ExtensionTokenScope } from '../../utils/extensionApiCore'

/** 闸门需要的最小宿主能力 */
export interface ScopeHost {
  logger: ScopedLogger
  send(res: http.ServerResponse, status: number, payload: unknown): void
}

/** 不满足时直接回 403 并返回 false，调用方立即 return */
export function requireScope(
  host: ScopeHost,
  auth: ExtensionRequestAuth,
  res: http.ServerResponse,
  required: ExtensionTokenScope
): boolean {
  if (auth.scopes === null) return true
  if (hasExtensionScope(auth.scopes, required)) return true
  host.logger.warn(`扩展 token 缺少 scope：${required}`)
  host.send(res, 403, { ok: false, code: 'insufficient_scope', error: 'Forbidden' })
  return false
}
