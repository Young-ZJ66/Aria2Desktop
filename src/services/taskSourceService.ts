/**
 * 任务原始来源存储
 *
 * 为什么需要：aria2 的 tellStatus 对种子/磁力任务不会返回原始 magnet/torrent
 * （files[].uris 为空），失败后「重试」只靠 tellStatus 必然拼不出可重新提交的请求。
 * 这里在添加任务时记录原始来源（URI 列表 / .torrent 内容 / metalink 内容）与提交选项，
 * 重试时优先用原始来源重建任务；应用重启后仍可从主进程存储恢复。
 */
import { devLog } from '@/utils/devLog'

export type TaskSource =
  | { kind: 'uri'; uris: string[] }
  | { kind: 'torrent'; torrent: string; uris?: string[] }
  | { kind: 'metalink'; metalink: string }

export interface TaskSourceRecord {
  source: TaskSource
  options?: Record<string, string | string[]>
  createdAt: number
}

const STORAGE_KEY = 'taskSources'
const MAX_RECORDS = 2000

class TaskSourceService {
  private records = new Map<string, TaskSourceRecord>()
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private persistTimer: ReturnType<typeof setTimeout> | null = null

  constructor() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const data = JSON.parse(raw)
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          this.records = new Map(Object.entries(data) as [string, TaskSourceRecord][])
        }
      }
    } catch {
      // 损坏的本地缓存不应影响任务列表
      try { localStorage.removeItem(STORAGE_KEY) } catch { /* 忽略 */ }
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (this.loadPromise) return this.loadPromise
    this.loadPromise = (async () => {
      try {
        const data = window.electronAPI?.getStoreValue
          ? await window.electronAPI.getStoreValue(STORAGE_KEY)
          : null
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const merged = new Map(Object.entries(data) as [string, TaskSourceRecord][])
          // 本地缓存里有、后端没有的记录不能丢。此前这里直接整体替换：后端刚建好还是空的
          // （例如从没有后端存储的版本升级过来）时，本地缓存的来源被清空，失败任务的重试
          // 就拼不出原始请求了。后端是权威数据源（同一 gid 以它为准），本地独有的记录并入。
          const localOnly = Array.from(this.records).filter(([gid]) => !merged.has(gid))
          if (localOnly.length > 0) {
            for (const [gid, record] of localOnly) merged.set(gid, record)
            this.trimToLimit(merged)
            this.schedulePersist()
          }
          this.records = merged
          devLog(`Loaded ${this.records.size} task sources from backend`)
        }
      } catch (error) {
        console.warn('Failed to load task sources:', error)
      } finally {
        this.loaded = true
      }
    })()
    try { await this.loadPromise } finally { this.loadPromise = null }
  }

  record(gid: string, source: TaskSource, options?: Record<string, string | string[]>): void {
    this.records.set(gid, { source, options, createdAt: Date.now() })
    while (this.records.size > MAX_RECORDS) {
      const oldest = this.records.keys().next()
      if (oldest.done) break
      this.records.delete(oldest.value)
    }
    this.schedulePersist()
  }

  /** 并集可能超出上限：按 createdAt 淘汰最旧的记录 */
  private trimToLimit(records: Map<string, TaskSourceRecord>): void {
    if (records.size <= MAX_RECORDS) return
    const oldestFirst = Array.from(records.entries())
      .sort((a, b) => (Number(a[1].createdAt) || 0) - (Number(b[1].createdAt) || 0))
    for (let i = 0; i < oldestFirst.length - MAX_RECORDS; i++) {
      const gid = oldestFirst[i]?.[0]
      if (gid !== undefined) records.delete(gid)
    }
  }

  get(gid: string): TaskSourceRecord | undefined {
    return this.records.get(gid)
  }

  remove(gid: string): void {
    if (!this.records.delete(gid)) return
    this.schedulePersist()
  }

  /** 清空某个连接之外的来源记录由调用方决定；这里提供全量清理用于诊断/重置 */
  clear(): void {
    this.records.clear()
    this.schedulePersist()
  }

  /**
   * 立即落盘（退出链路的 __flushPendingTaskData 调用）：取消合批定时器并等这次写入完成。
   * 没有待写的内容时什么都不做。
   */
  async flush(): Promise<void> {
    if (!this.persistTimer) return
    clearTimeout(this.persistTimer)
    this.persistTimer = null
    await this.persist()
  }

  private schedulePersist(): void {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.persist()
    }, 300)
  }

  private async persist(): Promise<void> {
    const data = Object.fromEntries(this.records)
    try {
      if (window.electronAPI?.setStoreValue) {
        await window.electronAPI.setStoreValue(STORAGE_KEY, data)
      } else {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
      }
    } catch (error) {
      console.warn('Failed to persist task sources:', error)
    }
  }
}

export const taskSourceService = new TaskSourceService()
