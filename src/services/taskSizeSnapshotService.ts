/**
 * 任务大小快照：让"从会话恢复的暂停任务"在界面上不再显示成 0 B / 0%。
 *
 * 为什么需要（用项目自带的 aria2c 1.37 实测）：aria2 从会话文件恢复暂停中的任务时，
 * 在任务被恢复之前并不加载控制文件，tellStatus 返回的 totalLength / completedLength
 * 都是 0，直到 unpause 之后才回到真实值。列表直接展示这两个字段，于是应用每次重启后，
 * 所有暂停中的任务都显示 0 B / 0%，看起来像已下载的内容丢了。
 *
 * 做法：每次拿到带真实大小的任务时记下 { totalLength, completedLength }（localStorage，
 * 与 taskTimeService 相同的合批落盘方式）；之后列表里若某个暂停中的任务大小为 0，
 * 就用快照补上。暂停中的任务不会变，所以快照就是它真实的大小；任务一旦恢复下载，
 * 引擎会报出新的真实值并覆盖快照。只补 paused 状态：活动/排队中的任务马上就会有真实值，
 * 补旧值反而会让进度条闪回。
 */
import { devLog } from '@/utils/devLog'

/** 一条任务在某个时刻的大小（字节数） */
export interface TaskSizeSnapshot {
  totalLength: number
  completedLength: number
  /** 最近一次在列表里见到它的时间，超限时据此淘汰最久没见的记录 */
  updatedAt: number
}

/** hydrate 只关心这几个字段，各种任务形状都能直接传进来 */
export interface SizeSnapshotTask {
  gid: string
  status: string
  totalLength: string
  completedLength: string
}

const STORAGE_KEY = 'taskSizeSnapshots'
/** gid 不会复用，任务删掉后记录就是垃圾；设上限防止本地存储无限膨胀 */
const MAX_RECORDS = 5000
const SAVE_DELAY_MS = 300

function parseLength(value: string): number {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

class TaskSizeSnapshotService {
  private snapshots = new Map<string, TaskSizeSnapshot>()
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  /** 本次运行里已经刷新过"最近出现时间"的 gid（每个 gid 每次运行最多触发一次写盘） */
  private touchedThisRun = new Set<string>()

  constructor() {
    this.loadFromStorage()
  }

  /** 快照条数（诊断与测试用） */
  get size(): number {
    return this.snapshots.size
  }

  /**
   * 记下带真实大小的任务，并用快照补全列表里"大小为 0 的暂停任务"。
   * 没有任何任务需要补全时原样返回同一个数组（调用方可以用引用判断有没有变化）。
   */
  hydrate<T extends SizeSnapshotTask>(tasks: T[]): T[] {
    let changed = false
    let needSave = false
    const result = tasks.map(task => {
      const totalLength = parseLength(task.totalLength)
      if (totalLength > 0) {
        needSave = this.record(task.gid, totalLength, parseLength(task.completedLength)) || needSave
        return task
      }
      // 引擎还没报出大小（典型：从会话恢复的暂停任务）。只补暂停中的：
      // 活动/排队中的任务马上就会有真实值，补旧值会让进度条闪回
      if (task.status !== 'paused') return task
      const snapshot = this.snapshots.get(task.gid)
      if (!snapshot) return task
      changed = true
      return {
        ...task,
        totalLength: String(snapshot.totalLength),
        completedLength: String(snapshot.completedLength)
      }
    })
    if (needSave) this.scheduleSave()
    return changed ? result : tasks
  }

  /** 立即落盘：退出链路（__flushPendingTaskData）调用 */
  flush(): void {
    if (!this.saveTimer) return
    clearTimeout(this.saveTimer)
    this.saveTimer = null
    this.saveToStorage()
  }

  /** 记入一条快照；大小真的变了（或本次运行首次见到）才需要写盘 */
  private record(gid: string, totalLength: number, completedLength: number): boolean {
    const clamped = Math.min(Math.max(completedLength, 0), totalLength)
    const previous = this.snapshots.get(gid)
    if (previous) {
      let touched = false
      if (!this.touchedThisRun.has(gid)) {
        // 刷新"最近出现时间"，淘汰时留下的是用户还在看的任务
        this.touchedThisRun.add(gid)
        previous.updatedAt = Date.now()
        touched = true
      }
      if (previous.totalLength === totalLength && previous.completedLength === clamped) return touched
      previous.totalLength = totalLength
      previous.completedLength = clamped
      return true
    }
    this.touchedThisRun.add(gid)
    this.snapshots.set(gid, { totalLength, completedLength: clamped, updatedAt: Date.now() })
    this.trim()
    return true
  }

  private trim(): void {
    if (this.snapshots.size <= MAX_RECORDS) return
    const oldest = [...this.snapshots.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    for (let i = 0; i < oldest.length - MAX_RECORDS; i++) {
      const gid = oldest[i]?.[0]
      if (gid !== undefined) this.snapshots.delete(gid)
    }
  }

  private loadFromStorage(): void {
    if (typeof localStorage === 'undefined') return
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (!raw) return
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [gid, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue
        const { totalLength, completedLength, updatedAt } = value as Partial<TaskSizeSnapshot>
        if (typeof totalLength !== 'number' || !(totalLength > 0)) continue
        this.snapshots.set(gid, {
          totalLength,
          completedLength: typeof completedLength === 'number' && completedLength > 0
            ? Math.min(completedLength, totalLength)
            : 0,
          updatedAt: typeof updatedAt === 'number' ? updatedAt : 0
        })
      }
    } catch (error) {
      devLog('Task size snapshot load failed:', error)
    }
  }

  private saveToStorage(): void {
    if (typeof localStorage === 'undefined') return
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(this.snapshots)))
    } catch (error) {
      devLog('Task size snapshot save failed:', error)
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveToStorage()
    }, SAVE_DELAY_MS)
  }
}

export const taskSizeSnapshotService = new TaskSizeSnapshotService()
