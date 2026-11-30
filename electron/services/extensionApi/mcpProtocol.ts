/**
 * MCP JSON-RPC 分发（initialize / ping / tools / resources / prompts）。
 *
 * 只做协议层的事：解析信封、按方法分发、把异常翻译成 JSON-RPC 错误。
 * 具体的引擎操作在 mcpTools / mcpResources，鉴权闸门在 scope，
 * 这样"协议形状变了"和"引擎调用变了"不会互相牵连。
 *
 * 通知（无 id）返回 202 无响应体；方法未知返回 -32601；
 * 工具执行失败用 buildToolErrorResult（isError: true），让模型看到原因而非协议错误。
 */
import type http from 'node:http'
import type { ScopedLogger } from '../../utils/logger'
import {
  MCP_CONFIRM_REQUIRED_TOOLS,
  MCP_ERROR_CODES,
  MCP_TOOL_SCOPES,
  buildInitializeResult,
  buildPromptsListResult,
  buildResourcesListResult,
  buildToolErrorResult,
  buildToolsListResult,
  isNotification,
  mcpError,
  mcpResult,
  optConfirm,
  parseToolCallParams
} from '../../utils/mcpCore'
import type { ExtensionRequestAuth } from '../../utils/extensionApiCore'
import { requireScope } from './scope'
import { readMcpResource, getMcpPrompt } from './mcpResources'
import { callMcpTool } from './mcpTools'

/** MCP 分发需要的宿主能力：日志、响应写出、应用版本 */
export interface McpHost {
  logger: ScopedLogger
  send(res: http.ServerResponse, status: number, payload: unknown): void
  deps: { getAppVersion(): string }
}

export async function handleMcpRequest(
  host: McpHost,
  body: Record<string, unknown>,
  res: http.ServerResponse,
  auth: ExtensionRequestAuth
): Promise<void> {
  const id = body.id
  const rpcId = typeof id === 'string' || typeof id === 'number' ? id : null
  const method = typeof body.method === 'string' ? body.method : ''

  // 通知（如 notifications/initialized）：MCP 要求无响应体
  if (isNotification(body)) {
    res.writeHead(202).end()
    return
  }

  if (!method) {
    host.send(res, 200, mcpError(rpcId, MCP_ERROR_CODES.invalidRequest, 'Missing method'))
    return
  }

  if (method === 'initialize') {
    host.send(res, 200, mcpResult(rpcId, buildInitializeResult(host.deps.getAppVersion())))
    return
  }

  if (method === 'ping') {
    host.send(res, 200, mcpResult(rpcId, {}))
    return
  }

  if (method === 'tools/list') {
    host.send(res, 200, mcpResult(rpcId, buildToolsListResult()))
    return
  }

  if (method === 'resources/list') {
    host.send(res, 200, mcpResult(rpcId, buildResourcesListResult()))
    return
  }

  const mcpParams = typeof body.params === 'object' && body.params !== null
    ? (body.params as Record<string, unknown>)
    : {}

  if (method === 'resources/read') {
    // 资源内容是任务清单与引擎状态：只有 tasks:read 才配读（此前完全没校验）
    if (!requireScope(host, auth, res, 'tasks:read')) return
    const uri = typeof mcpParams.uri === 'string' ? mcpParams.uri : ''
    try {
      const contents = await readMcpResource(uri)
      host.send(res, 200, mcpResult(rpcId, { contents }))
    } catch (error) {
      host.send(res, 200, mcpError(rpcId, MCP_ERROR_CODES.invalidParams, error instanceof Error ? error.message : String(error)))
    }
    return
  }

  if (method === 'prompts/list') {
    host.send(res, 200, mcpResult(rpcId, buildPromptsListResult()))
    return
  }

  if (method === 'prompts/get') {
    // 提示词模板会把任务数据拼进上下文，同属读取类能力
    if (!requireScope(host, auth, res, 'tasks:read')) return
    const name = typeof mcpParams.name === 'string' ? mcpParams.name : ''
    try {
      const result = await getMcpPrompt(name, mcpParams.arguments)
      host.send(res, 200, mcpResult(rpcId, result))
    } catch (error) {
      host.send(res, 200, mcpError(rpcId, MCP_ERROR_CODES.invalidParams, error instanceof Error ? error.message : String(error)))
    }
    return
  }

  if (method === 'tools/call') {
    const parsed = parseToolCallParams(body.params)
    if ('error' in parsed) {
      host.send(res, 200, mcpError(rpcId, MCP_ERROR_CODES.invalidParams, parsed.error))
      return
    }
    /**
     * 工具级 scope：MCP 之前完全没有 scope 校验，只读 token 也能删任务。
     * 未登记 scope 一律拒绝（fail closed）：新增工具若忘记登记，绝不能退化成
     * "免鉴权可调用"——那等于把最小权限设计变成后门。
     */
    const requiredScope = MCP_TOOL_SCOPES[parsed.toolName]
    if (!requiredScope) {
      host.send(
        res,
        200,
        mcpResult(rpcId, buildToolErrorResult('Tool "' + parsed.toolName + '" has no registered scope; refusing to execute.'))
      )
      return
    }
    if (!requireScope(host, auth, res, requiredScope)) return

    // 破坏性工具必须显式确认：返回可读错误让模型去问用户，而不是直接执行
    if (
      (MCP_CONFIRM_REQUIRED_TOOLS as readonly string[]).includes(parsed.toolName) &&
      !optConfirm(parsed.args)
    ) {
      host.send(
        res,
        200,
        mcpResult(
          rpcId,
          buildToolErrorResult(
            parsed.toolName + ' is destructive and requires confirm=true. Ask the user for permission first, then call it again with confirm: true.'
          )
        )
      )
      return
    }

    const result = await callMcpTool({ logger: host.logger }, parsed.toolName, parsed.args)
    host.send(res, 200, mcpResult(rpcId, result))
    return
  }

  host.send(res, 200, mcpError(rpcId, MCP_ERROR_CODES.methodNotFound, 'Unknown method: ' + method))
}
