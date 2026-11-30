import { app } from 'electron'
import * as path from 'path'
import { HistoryDatabase } from '../../services/historyDatabase'
import { type IpcHandlerContext } from './shared'

/**
 * 已完成任务记录持久化到 userData（替代 localStorage，规避配额限制）。
 *
 * 后端是 SQLite（node:sqlite 不可用时自动回落 JSON 文件），见 services/historyDatabase。
 * 通道保持"全量 save + 增量 save-one/delete"两套：JSON 回退环境下没有增量能力，
 * 渲染层据 fallback 标志改走全量保存，因此全量通道不能删。
 */
export function registerPersistedTasksHandlers(ctx: IpcHandlerContext): void {
  const jsonPath = path.join(app.getPath('userData'), 'persisted-tasks.json')
  const dbPath = path.join(app.getPath('userData'), 'download-history.db')
  const history = new HistoryDatabase(dbPath, jsonPath)
  // 交给 facade 持有：shutdown() 时要 close()，否则 SQLite 句柄会拖住进程退出
  ctx.setHistoryDatabase(history)

  // 失败态为 {}（渲染层按对象消费），非默认的 Unauthorized 对象
  ctx.handle('persisted-tasks-load', async () => history.loadAll(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: {}
  })

  ctx.handle('persisted-tasks-save', async (event, data: unknown) => {
    // SQLite 按行存储，不再受原 JSON 文件 10MB 字符串上限限制。
    // 渲染层仍以对象形式提交；非对象输入直接拒绝，避免污染数据库。
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { success: false, error: 'Invalid history payload' }
    }
    return history.saveAll(data as Record<string, unknown>)
  }, { getMainWindow: ctx.getMainWindow })

  // —— 增量通道（SQLite 后端）：完成一条写一条、删哪条删哪条，不再全量重写 ——
  // save 全量通道仍保留：localStorage 回退环境（node:sqlite 不可用）与首次全量同步还在用。

  // 单条写入（每完成一个任务一次）
  ctx.handle('persisted-tasks-save-one', async (_event, gid: unknown, task: unknown) => {
    if (typeof gid !== 'string' || !gid) return { success: false, error: 'Invalid gid' }
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
      return { success: false, error: 'Invalid history task' }
    }
    return history.saveOne(gid, task)
  }, { getMainWindow: ctx.getMainWindow })

  // 批量增量删除（单条删除也走这里）
  ctx.handle('persisted-tasks-delete', async (_event, gids: unknown) => {
    if (!Array.isArray(gids)) return { success: false, error: 'Invalid gids' }
    // 上限防滥用：一次请求最多删 1000 条（与主进程分批删除上限同口径）
    const normalized = gids
      .filter((g): g is string => typeof g === 'string' && g.length > 0)
      .slice(0, 1000)
    if (!history.enabled) {
      // JSON 回退后端没有增量删除：主进程返回提示，渲染层据此改走全量保存
      return { success: false, error: 'unsupported', fallback: true }
    }
    return history.deleteMany(normalized)
  }, { getMainWindow: ctx.getMainWindow })

  // 清空全部历史
  ctx.handle('persisted-tasks-clear', async () => history.deleteAll(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { success: false, error: 'Unauthorized' }
  })

  // 历史统计：诊断页展示后端类型与记录数（SQLite 可用时不再有 10MB 上限）
  ctx.handle('persisted-tasks-stats', async () => history.getStats(), {
    getMainWindow: ctx.getMainWindow,
    failureValue: { count: 0, backend: 'json' }
  })
}
