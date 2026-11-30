import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** completionRuleService 覆盖率补测：缺省字段、相对目录、extract 失败与空 actions。 */
const holder = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  notifications: [] as Array<Record<string, unknown>>,
  notifySupported: true,
  rpc: vi.fn(async (..._args: unknown[]) => ({})),
  openPath: vi.fn(async (_file: string) => ''),
  extractResult: { success: true } as Record<string, unknown>,
  enqueue: vi.fn(),
  warn: vi.fn(),
  info: vi.fn()
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '', getLocale: () => 'en-US' },
  Notification: class {
    static isSupported() { return holder.notifySupported }
    constructor(options: Record<string, unknown>) { holder.notifications.push(options) }
    show() {}
  },
  shell: { openPath: (file: string) => holder.openPath(file) }
}))
vi.mock('electron-log/main', () => ({
  default: { debug: vi.fn(), info: holder.info, warn: holder.warn, error: vi.fn(), transports: { file: {}, console: {} } }
}))
vi.mock('../utils/aria2Rpc', () => ({ callAria2Rpc: (...args: unknown[]) => holder.rpc(...args) }))
vi.mock('../utils/activeRpcConfig', () => ({ activeRpcOptions: () => ({}) }))
vi.mock('../utils/settingsAccessor', () => ({ getSettingsFresh: () => holder.settings }))
vi.mock('./archiveService', () => ({ extractArchive: vi.fn(async () => holder.extractResult) }))
vi.mock('./webhookDispatchService', () => ({ getWebhookDispatchService: () => ({ enqueue: holder.enqueue }) }))
vi.mock('../utils/mainProcessCopy', () => ({ downloadNotificationTitle: () => 'title' }))
vi.mock('../utils/mainLocale', () => ({ mainLocaleFrom: () => 'en' }))

const { applyCompletionRules, applyCompletionRulesForTask } = await import('./completionRuleService')

function setRules(rules: unknown[]) { holder.settings = { completionRules: rules } }

describe('completionRuleService 覆盖补测', () => {
  let tmpDir: string
  beforeEach(() => {
    holder.notifications = []
    holder.extractResult = { success: true }
    holder.enqueue.mockClear()
    holder.warn.mockClear()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'completion-cov2-'))
  })

  it('completionRules 缺失时直接返回 false', async () => {
    holder.settings = {}
    await expect(applyCompletionRulesForTask({ status: 'complete', dir: tmpDir, files: [] })).resolves.toBe(false)
    await expect(applyCompletionRules('g')).resolves.toBe(false)
  })

  it('task.files 缺失与 file.path 为空时安全处理', async () => {
    setRules([{ id: 'r', name: 'all', enabled: true, actions: [] }])
    holder.rpc = vi.fn(async () => ({ gid: 'g', status: 'complete' }))
    await expect(applyCompletionRules('g')).resolves.toBe(true)

    holder.rpc = vi.fn(async () => ({ gid: 'g2', status: 'complete', files: [{ path: '' }] }))
    await expect(applyCompletionRules('g2')).resolves.toBe(true)
  })

  it('category 条件在 settings.category 缺失时使用空分类列表', async () => {
    holder.settings = { completionRules: [{ id: 'r', name: 'cat', enabled: true, condition: { category: 'video' }, actions: [] }] }
    await expect(applyCompletionRulesForTask({ status: 'complete', dir: tmpDir, files: [path.join(tmpDir, 'a.mkv')] })).resolves.toBe(false)
  })

  it('move 在 task.dir 为相对路径时使用 basename 目标', async () => {
    const source = path.join(tmpDir, 'relative-source.mkv')
    fs.writeFileSync(source, 'x')
    const targetDir = path.join(tmpDir, 'out')
    setRules([{ id: 'r', name: 'move', enabled: true, actions: [{ type: 'move', targetDir }] }])
    await applyCompletionRulesForTask({ status: 'complete', dir: 'relative-dir', files: [source] })
    expect(fs.existsSync(path.join(targetDir, 'relative-source.mkv'))).toBe(true)
  })

  it('move 在 dir 为空且无文件时 taskDir 回退空串', async () => {
    setRules([{ id: 'r', name: 'move', enabled: true, actions: [{ type: 'move', targetDir: path.join(tmpDir, 'out2') }] }])
    await expect(applyCompletionRulesForTask({ status: 'complete', dir: '', files: [] })).resolves.toBe(true)
  })

  it('webhook 在 status 为空时回退 complete/error 与空 dir', async () => {
    setRules([{ id: 'r', name: 'hook', enabled: true, actions: [{ type: 'webhook', url: 'https://example.com/h', method: 'POST' }] }])
    await applyCompletionRulesForTask({ status: 'error', dir: '', files: [] })
    expect(holder.enqueue).toHaveBeenCalledTimes(1)
    expect(holder.enqueue.mock.calls[0][1]).toMatchObject({ event: 'download.error', status: 'error', dir: '', gid: '', name: '' })
  })

  it('extract 失败时记录原因但不抛错', async () => {
    const source = path.join(tmpDir, 'archive.zip')
    fs.writeFileSync(source, 'x')
    holder.extractResult = { success: false, reason: 'tar_not_available' }
    setRules([{ id: 'r', name: 'unzip', enabled: true, actions: [{ type: 'extract' }] }])
    await expect(applyCompletionRulesForTask({ status: 'complete', dir: tmpDir, files: [source] })).resolves.toBe(true)
    expect(holder.warn.mock.calls.some(call => String(call[0]).includes('自动解压失败'))).toBe(true)
  })

  it('rules/actions 缺省字段按空数组处理', async () => {
    holder.settings = { completionRules: undefined }
    await expect(applyCompletionRulesForTask({ status: 'complete', dir: tmpDir, files: [] })).resolves.toBe(false)
    holder.settings = { completionRules: [{ id: 'r', name: 'no-actions', enabled: true }] }
    await expect(applyCompletionRulesForTask({ status: 'complete', dir: tmpDir, files: [] })).resolves.toBe(true)
    holder.rpc = vi.fn(async () => ({ gid: 'g3', status: 'complete', dir: tmpDir, files: [] }))
    holder.settings = { completionRules: [{ id: 'r', name: 'no-actions', enabled: true }] }
    await expect(applyCompletionRules('g3')).resolves.toBe(true)
  })
})
