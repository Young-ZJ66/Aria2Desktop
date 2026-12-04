/**
 * MCP（Model Context Protocol）端点核心：工具定义、JSON-RPC 响应构造、参数校验。
 *
 * 为什么内置 MCP：AI 客户端（Claude Desktop / Cursor / 各类 Agent）可以用自然语言
 * 直接驱动下载——"把这个链接下了""下完暂停"——无需用户手动点界面。Gopeed 已先行，
 * 本项目复用既有本地接口（Bearer 鉴权 + SSRF 白名单）即可低成本跟进。
 *
 * 协议：JSON-RPC 2.0（MCP 基础协议）。实现最小可用子集：
 *   initialize / tools/list / tools/call / notifications/*（忽略）
 * 传输：Streamable HTTP 的简化形态——单次 POST 请求-响应（不支持 SSE 流式）。
 *
 * 安全：工具集只覆盖下载管理（添加/查询/暂停/恢复），不暴露文件系统操作；
 * URL 仍走 isAllowedDownloadUri 白名单（在 extensionApiServer 内校验）。
 */

export const MCP_PROTOCOL_VERSION = '2024-11-05'
export const MCP_SERVER_NAME = 'aria2-desktop'

/**
 * MCP 工具行为标注（对应规范的 ToolAnnotations）。
 *
 * 为什么必须有：客户端据此决定是否要二次确认、是否可并发调用。
 * 之前 22 个工具全部没有标注，模型无从判断 remove_task 会改变状态。
 */
export interface McpToolAnnotations {
  /** 只读：调用不改变任何状态 */
  readOnlyHint?: boolean
  /** 破坏性：可能移除任务/结果（不删文件，但用户仍会丢失队列项） */
  destructiveHint?: boolean
  /** 幂等：重复调用结果一致 */
  idempotentHint?: boolean
  /** 依赖外部系统（aria2 引擎） */
  openWorldHint?: boolean
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: {
    type: 'object'
    properties: Record<string, { type: string; description?: string; enum?: string[] }>
    required?: string[]
  }
  annotations?: McpToolAnnotations
}

/** 暴露给 AI 客户端的工具清单（描述写给模型看，需明确副作用与参数语义） */
export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'add_download',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      'Add a download task to Aria2 Desktop. Supports http/https/ftp URLs and magnet links. The app applies its own category folders and duplicate detection.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL or magnet link to download' },
        fileName: { type: 'string', description: 'Optional explicit file name for the download' }
      },
      required: ['url']
    }
  },
  {
    name: 'resolve_and_download',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      'One-step download using the app resolution pipeline: detects the real file name, applies the configured category folder, and renames duplicates. Use this instead of add_download for normal downloads; it returns gid, directory and final file name.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The http/https/ftp URL or magnet link to download' },
        fileName: { type: 'string', description: 'Optional explicit file name; the app still sanitizes it' }
      },
      required: ['url']
    }
  },
  {
    name: 'list_tasks',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description:
      'List download tasks with concise status. Use the status filter to narrow down: active (downloading), waiting (queued or paused), stopped (completed or failed).',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: 'Filter by task state; omit to list active and waiting tasks',
          enum: ['active', 'waiting', 'stopped', 'all']
        },
        limit: { type: 'number', description: 'Maximum number of tasks to return (default 20)' }
      }
    }
  },
  {
    name: 'get_download_overview',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description:
      'Get one consolidated overview of the download engine: global speeds and counts plus concise active, waiting and stopped task lists. Use this first instead of calling get_global_stats and list_tasks separately.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_download_status',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description:
      'Get overall download statistics: global speed, number of active/waiting/stopped tasks. Pass gid to get one task instead.',
    inputSchema: {
      type: 'object',
      properties: {
        gid: { type: 'string', description: 'Optional task gid; when set returns that task instead of global stats' }
      }
    }
  },
  {
    name: 'get_task_status',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'Get detailed status of one download task by gid (progress, speed, files, error).',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'diagnose_task',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description:
      'Diagnose one download in a single call: status, error details, servers, peers, progress and likely causes with suggested next steps. Requires a gid from list_tasks.',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'pause_task',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Pause a download task by its gid. Use list_tasks to obtain gids.',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'resume_task',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Resume (unpause) a paused download task by its gid.',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'remove_task',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    description:
      'Remove a download task and its aria2 result entry. Downloaded files are NOT deleted. Use list_tasks to obtain gids. Requires the tasks:delete scope.',
    inputSchema: {
      type: 'object',
      properties: {
        gid: { type: 'string', description: 'Task gid shown by list_tasks' },
        confirm: {
          type: 'boolean',
          description: 'Must be true. Removing a task is destructive; call again with confirm=true after the user agrees.'
        }
      },
      required: ['gid', 'confirm']
    }
  },
  {
    name: 'pause_all',
    // 影响整个队列（含正在下载的任务），属于破坏性操作：客户端应据此弹确认
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description: 'Pause all active download tasks. Requires confirm=true because it affects every task.',
    inputSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true. Pausing everything affects the whole queue.' }
      },
      required: ['confirm']
    }
  },
  {
    name: 'resume_all',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Resume all paused/waiting download tasks.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'set_speed_limit',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description:
      'Set the global download speed limit in bytes per second. Use 0 to remove the limit. Upload limit can optionally be set too.',
    inputSchema: {
      type: 'object',
      properties: {
        download: { type: 'number', description: 'Download limit in bytes/s; 0 means unlimited' },
        upload: { type: 'number', description: 'Optional upload limit in bytes/s; 0 means unlimited' }
      },
      required: ['download']
    }
  },
  {
    name: 'get_global_stats',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'Get global download/upload speed and active, waiting and stopped task counts.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_version',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'Get the aria2 engine version and enabled feature list.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_session_info',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'Get aria2 session id and the list of features supported by the engine.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_task_peers',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'List peers (address, speed, progress) for a BitTorrent task.',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'get_task_servers',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'List file servers and their download speed for a task.',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'get_task_files',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'List the files belonging to a task with their size, completion and selected state.',
    inputSchema: {
      type: 'object',
      properties: { gid: { type: 'string', description: 'Task gid shown by list_tasks' } },
      required: ['gid']
    }
  },
  {
    name: 'change_task_position',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description:
      'Move a waiting task in the download queue. how=POS_SET uses an absolute 0-based position; POS_CUR is relative to the current position; POS_END appends to the end.',
    inputSchema: {
      type: 'object',
      properties: {
        gid: { type: 'string', description: 'Task gid shown by list_tasks' },
        position: { type: 'number', description: 'Target position (0-based)' },
        how: {
          type: 'string',
          description: 'Position mode, default POS_SET',
          enum: ['POS_SET', 'POS_CUR', 'POS_END']
        }
      },
      required: ['gid', 'position']
    }
  },
  {
    name: 'set_task_speed_limit',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description:
      'Set per-task download and/or upload speed limits in bytes per second. Use 0 to remove a limit.',
    inputSchema: {
      type: 'object',
      properties: {
        gid: { type: 'string', description: 'Task gid shown by list_tasks' },
        download: { type: 'number', description: 'Download limit in bytes/s; 0 means unlimited' },
        upload: { type: 'number', description: 'Optional upload limit in bytes/s; 0 means unlimited' }
      },
      required: ['gid']
    }
  },
  {
    name: 'set_max_concurrent',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Set the maximum number of simultaneous downloads (1-50).',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'number', description: 'Maximum concurrent downloads, 1-50' } },
      required: ['value']
    }
  },
  {
    name: 'get_global_options',
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: 'Get current aria2 global options (speed limits, concurrency, directories and more).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'purge_download_result',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    description:
      'Remove one stopped task result entry without deleting any downloaded file. Requires confirm=true and the tasks:delete scope.',
    inputSchema: {
      type: 'object',
      properties: {
        gid: { type: 'string', description: 'Stopped task gid shown by list_tasks' },
        confirm: { type: 'boolean', description: 'Must be true. The task record is removed from the list.' }
      },
      required: ['gid', 'confirm']
    }
  },
  {
    name: 'save_session',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Persist the current download session so it can be restored after restart.',
    inputSchema: { type: 'object', properties: {} }
  }
]

/**
 * 每个 MCP 工具所需的最小扩展 token scope。
 *
 * 为什么按工具而不是整个 /api/mcp 端点：端点级只给一个 scope 时，只读客户端
 * 也会拿到能删任务的能力；反过来只给 tasks:read 又会让 add_download 失败。
 * 这里按工具声明，handleMcp 在 tools/call 前逐项校验。
 *
 * 删除类工具（remove_task / purge_download_result）要求 tasks:delete 而不是 tasks:control：
 * 默认配对令牌不含 tasks:delete（见 DEFAULT_EXTENSION_TOKEN_SCOPES），若退化到 tasks:control，
 * "默认不签发删除权限"的最小权限设计就被整个 MCP 端点绕过了。
 */
export const MCP_TOOL_SCOPES: Record<string, 'download:add' | 'tasks:read' | 'tasks:control' | 'tasks:delete'> = {
  add_download: 'download:add',
  resolve_and_download: 'download:add',
  list_tasks: 'tasks:read',
  get_download_overview: 'tasks:read',
  get_download_status: 'tasks:read',
  get_task_status: 'tasks:read',
  diagnose_task: 'tasks:read',
  pause_task: 'tasks:control',
  resume_task: 'tasks:control',
  remove_task: 'tasks:delete',
  pause_all: 'tasks:control',
  resume_all: 'tasks:control',
  set_speed_limit: 'tasks:control',
  get_global_stats: 'tasks:read',
  get_version: 'tasks:read',
  get_session_info: 'tasks:read',
  get_task_peers: 'tasks:read',
  get_task_servers: 'tasks:read',
  get_task_files: 'tasks:read',
  change_task_position: 'tasks:control',
  set_task_speed_limit: 'tasks:control',
  set_max_concurrent: 'tasks:control',
  get_global_options: 'tasks:read',
  purge_download_result: 'tasks:delete',
  save_session: 'tasks:control'
}

/**
 * 破坏性工具：必须显式传 confirm: true 才执行。
 *
 * 为什么不用 prompt/交互：MCP 客户端不保证有人盯着；把确认做成参数，
 * 模型必须先向用户确认再调用第二次，审计日志也能看出是否走过确认。
 */
export const MCP_CONFIRM_REQUIRED_TOOLS = ['remove_task', 'pause_all', 'purge_download_result'] as const

/** 从工具参数里读 confirm 标志（只接受布尔 true） */
export function optConfirm(args: Record<string, unknown>): boolean {
  return args.confirm === true
}

/** JSON-RPC 成功响应 */
export function mcpResult(id: string | number | null, result: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id, result }
}

/** JSON-RPC 错误响应 */
export function mcpError(
  id: string | number | null,
  code: number,
  message: string
): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

/** MCP 标准错误码（JSON-RPC 保留段） */
export const MCP_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603
} as const

/** MCP resource 清单：AI 客户端可读取的只读数据源 */
export const MCP_RESOURCES = [
  {
    uri: 'aria2://status/global',
    name: 'Global download statistics',
    description: 'Current global speed and task counts',
    mimeType: 'application/json'
  },
  {
    uri: 'aria2://tasks/active',
    name: 'Active downloads',
    description: 'All currently active download tasks',
    mimeType: 'application/json'
  },
  {
    uri: 'aria2://tasks/waiting',
    name: 'Waiting downloads',
    description: 'Queued and paused download tasks',
    mimeType: 'application/json'
  },
  {
    uri: 'aria2://tasks/stopped',
    name: 'Stopped downloads',
    description: 'Completed, failed and removed tasks',
    mimeType: 'application/json'
  }
] as const

/** MCP prompt 模板：让客户端一键生成常用分析请求 */
export const MCP_PROMPTS = [
  {
    name: 'download_summary',
    description: 'Summarize current downloads, speeds and any failures',
    arguments: [{ name: 'status', description: 'Optional status filter', required: false }]
  },
  {
    name: 'diagnose_downloads',
    description: 'Diagnose slow or failed downloads using task and peer details',
    arguments: [{ name: 'gid', description: 'Optional task gid', required: false }]
  }
] as const

/** initialize 响应（协议协商结果） */
export function buildInitializeResult(serverVersion: string): Record<string, unknown> {
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: { tools: {}, resources: {}, prompts: {} },
    serverInfo: { name: MCP_SERVER_NAME, version: serverVersion }
  }
}

/** resources/list 响应 */
export function buildResourcesListResult(): Record<string, unknown> {
  return { resources: MCP_RESOURCES }
}

/** prompts/list 响应 */
export function buildPromptsListResult(): Record<string, unknown> {
  return { prompts: MCP_PROMPTS }
}

/** tools/list 响应 */
export function buildToolsListResult(): Record<string, unknown> {
  return { tools: MCP_TOOLS }
}

/** tools/call 的 success 包装 */
export function buildToolTextResult(text: string): Record<string, unknown> {
  return { content: [{ type: 'text', text }] }
}

/** tools/call 的 error 包装（isError 让模型知道调用失败） */
export function buildToolErrorResult(text: string): Record<string, unknown> {
  return { content: [{ type: 'text', text }], isError: true }
}

/**
 * 判断 JSON-RPC 消息是否通知（无 id）：通知不应有响应体（HTTP 202）。
 */
export function isNotification(message: { id?: unknown }): boolean {
  return message.id === undefined || message.id === null
}

/** 校验 tools/call 的参数形状：返回工具名与 arguments，非法时返回 error 文案 */
export function parseToolCallParams(
  params: unknown
): { toolName: string; args: Record<string, unknown> } | { error: string } {
  if (typeof params !== 'object' || params === null) return { error: 'params must be an object' }
  const p = params as { name?: unknown; arguments?: unknown }
  if (typeof p.name !== 'string' || !p.name.trim()) return { error: 'params.name must be a non-empty string' }
  const args =
    typeof p.arguments === 'object' && p.arguments !== null ? (p.arguments as Record<string, unknown>) : {}
  return { toolName: p.name.trim(), args }
}

/** 从工具参数中取字符串（缺失返回 undefined，非字符串返回 null 表示非法） */
export function optString(args: Record<string, unknown>, key: string): string | undefined | null {
  const v = args[key]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 从工具参数中取数字（缺失返回 defaultValue；非法返回 null） */
export function optNumber(args: Record<string, unknown>, key: string, defaultValue: number): number | null {
  const v = args[key]
  if (v === undefined || v === null) return defaultValue
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  return Math.trunc(v)
}

/** 任务名解析所需的字段（与 aria2 tellStatus 返回形状对齐） */
export interface TaskNameInput {
  gid?: unknown
  bittorrent?: { info?: { name?: unknown } }
  files?: Array<{ path?: unknown; uris?: Array<{ uri?: unknown }> }>
}

/** 任务名最大长度：够区分任务，又不会让一条恶意名占满模型上下文 */
export const MCP_TASK_NAME_MAX_LENGTH = 120

/**
 * 清洗任务名：去掉控制字符与双向文本覆盖符，压平空白并限长。
 *
 * 为什么必须做：任务名来自远端（BT info.name / URL 末段），完全由下载源控制。
 * 恶意名可以塞 ANSI 转义、U+202E 反向显示或超长文本，直接进 AI 上下文就是提示注入面。
 */
export function sanitizeTaskName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = raw.replace(/[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, ' ')
  const collapsed = stripped.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= MCP_TASK_NAME_MAX_LENGTH) return collapsed
  return `${collapsed.slice(0, MCP_TASK_NAME_MAX_LENGTH)}…`
}

/**
 * 任务显示名：BT 名 → 文件路径末段 → URI 末段 → gid。
 *
 * 为什么需要 URI 兜底：下载尚未开始时 aria2 的 files[].path 为空串，
 * 而 AI 客户端只能看到这里给的名字——为空就完全无法分辨任务是哪个。
 * 实测（v1.2.3 打包版）：错误/未开始任务若只取 path，name 全是空串。
 */
export function pickTaskName(task: TaskNameInput): string {
  const btName = task.bittorrent?.info?.name
  if (typeof btName === 'string' && btName.trim()) return sanitizeTaskName(btName)

  const files = Array.isArray(task.files) ? task.files : []
  for (const f of files) {
    const p = typeof f.path === 'string' ? f.path : ''
    if (!p) continue
    const base = p.split(/[\\/]/).pop()
    if (base) return sanitizeTaskName(base)
  }

  for (const f of files) {
    const uris = Array.isArray(f.uris) ? f.uris : []
    for (const u of uris) {
      const uri = typeof u.uri === 'string' ? u.uri : ''
      if (!uri) continue
      try {
        const url = new URL(uri)
        const last = url.pathname.split('/').filter(Boolean).pop() ?? ''
        const decoded = decodeURIComponent(last)
        if (decoded) return sanitizeTaskName(decoded)
      } catch {
        // magnet / 非法 URI：跳过（它们的文件名在 dn 参数里，不在此处展开）
      }
    }
  }

  return typeof task.gid === 'string' ? task.gid : ''
}
