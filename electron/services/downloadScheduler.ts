/**
 * 定时下载调度服务
 *
 * 按「常规设置 → 定时下载」的时间规则自动暂停/恢复全部任务：
 * - 窗口开始（out→in）：unpause-all
 * - 窗口结束（in→out）：pause-all
 * - 首次检查（应用启动 / 引擎重启 / 刚开启调度）：按当前状态对齐一次，
 *   否则在窗口外启动应用时整个窗口都不会暂停
 *
 * 记忆只在 RPC 成功后更新：引擎没起来时下一分钟自动重试，不会丢掉这次翻转。
 * 同一窗口内用户手动暂停/恢复不会被覆盖（状态没翻转就不动作）。
 *
 * "哪些任务是被本调度器暂停的"会落盘（见 STATE_FILE_NAME）：aria2 重启后把暂停的任务
 * 原样恢复成暂停，不借助记录就无法把它们与用户手动暂停的任务区分开。
 */

import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import { callAria2Rpc } from '../utils/aria2Rpc'
import { getSettingsFresh } from '../utils/settingsAccessor'
import { activeRpcOptions } from '../utils/activeRpcConfig'
import { createLogger } from '../utils/logger'
import {
  formatClockTime,
  pickUserPausedGids,
  resolveDownloadScheduleState,
  resolveScheduleAction,
  shouldResumeWhenDisabled,
  type DownloadScheduleConfig
} from '../utils/downloadScheduleCore'

// 本文件日志文案自带 [DownloadScheduler] 前缀（历史风格），故 scope 传空避免前缀重复
const logger = createLogger('')

/** 检查间隔（1 分钟，与速度调度器一致） */
const CHECK_INTERVAL_MS = 60 * 1000

/**
 * 调度器暂停记录的持久化文件（位于 userData）。
 *
 * 为什么必须落盘：aria2 会把暂停的任务连同 pause=true 写进会话文件，重启后**原样恢复为暂停**
 * （用项目自带的 aria2c 1.37 实测）。于是"时段外退出应用再启动"之后，引擎里处于暂停的任务
 * 既可能是用户手动暂停的，也可能是上个时段结束时本调度器暂停的——仅凭引擎状态无法区分。
 * 早先的实现把首次对齐时看到的全部暂停任务都当成"用户手动暂停"，进入时段后一个都不恢复。
 */
const STATE_FILE_NAME = 'download-schedule-state.json'

/** 持久化记录的形状；只认 schedulerPaused 一个字段 */
interface PersistedScheduleState {
  schedulerPaused?: unknown
}

/** 读出持久化记录里的 gid 列表：形状不对（缺字段/不是数组/混入非字符串）一律按空处理 */
function readPausedGids(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return []
  const list = (raw as PersistedScheduleState).schedulerPaused
  if (!Array.isArray(list)) return []
  return list.filter((gid): gid is string => typeof gid === 'string' && gid !== '')
}

/** userData 目录；拿不到（极早期启动 / 异常环境）时返回 null，本次运行不持久化 */
function resolveUserDataDir(): string | null {
  try {
    return app.getPath('userData')
  } catch {
    return null
  }
}

export class DownloadScheduler {
  private timer: NodeJS.Timeout | null = null
  private lastState: 'in-window' | 'out-window' | null = null
  /** 进入窗口前用户就手动暂停的任务：恢复窗口时要把它们按回暂停 */
  private pausedByUser = new Set<string>()
  /**
   * 被本调度器暂停的任务（窗口结束时除用户手动暂停以外的全部任务）。
   * 进入时段只恢复这一类；集合每次变化都落盘，供应用重启后的首次对齐使用。
   */
  private schedulerPaused = new Set<string>()
  /** 持久化记录是否已读入（惰性：首次 check() 时读） */
  private stateLoaded = false
  /** 记录文件所在目录：测试注入临时目录，缺省取 userData */
  private stateDir: string | null

  constructor(stateDir?: string) {
    this.stateDir = stateDir ?? null
  }

  start(): void {
    this.stop()
    this.lastState = null
    this.check()
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 引擎（重新）启动后重置记忆并立即检查（记忆清空 → 走"首次检查对齐"分支）。
   *
   * 注意：aria2 重启后会把会话里的任务**原样恢复**——暂停的仍是暂停（pause=true），
   * 并不会"把暂停的任务重新拉起来"。所以对齐时必须靠 schedulerPaused 记录区分
   * "用户手动暂停"与"本调度器暂停"，否则进入时段后一个任务都不会恢复。
   */
  reapply(): void {
    this.lastState = null
    this.check()
  }

  private readConfig(): DownloadScheduleConfig {
    const settings = getSettingsFresh()
    const schedule = settings.downloadSchedule
    if (!schedule) return { enabled: false, rules: [] }
    return {
      enabled: schedule.enabled === true,
      rules: (schedule.rules ?? []).map(rule => ({ ...rule, enabled: rule.enabled !== false }))
    }
  }

  check(): void {
    this.ensureStateLoaded()
    const config = this.readConfig()
    // 调度关闭时清空记忆：重新开启的那一刻按"首次检查"处理，立刻对齐一次，
    // 而不是等下一个窗口边界（否则在窗口外开启调度会一直跑到边界为止）
    if (!config.enabled) {
      // 关闭前正处于"窗口结束、任务被我们暂停"的状态，或持久化记录里还有本调度器暂停的任务
      //（例如时段外退出后重启、引擎尚未起来时用户就关掉了调度）：关掉调度就该继续下载，
      // 否则任务会一直停着，用户只能手动一个个点开始。
      const resumeNeeded = shouldResumeWhenDisabled(this.lastState) || this.schedulerPaused.size > 0
      // lastState 为空说明本次运行还没经历过窗口结束：用户手动暂停的任务要现读一次才认得出来
      const captureUserPaused = this.lastState === null
      this.lastState = null
      if (resumeNeeded) {
        void this.resumeBecauseDisabled(activeRpcOptions(), captureUserPaused)
      }
      return
    }
    const now = new Date()
    const current = resolveDownloadScheduleState(config, now.getDay(), formatClockTime(now))
    const action = resolveScheduleAction(this.lastState, current)
    if (!action) return

    const rpc = activeRpcOptions()
    if (action === 'pause-all') {
      void this.applyPauseAll(rpc, current)
    } else {
      void this.applyUnpauseAll(rpc, current)
    }
  }

  /** 窗口结束：暂停全部。先记下用户原本就暂停的任务，恢复时把它们放回去 */
  private async applyPauseAll(
    rpc: ReturnType<typeof activeRpcOptions>,
    current: 'in-window' | 'out-window'
  ): Promise<void> {
    // 当前处于暂停的任务里，不是本调度器暂停的那部分才是用户手动暂停的
    //（引擎重启会把两类任务一起恢复成暂停，全靠 schedulerPaused 记录才分得开）
    this.pausedByUser = await this.collectUserPausedGids(rpc)
    try {
      await callAria2Rpc({ ...rpc, method: 'aria2.pauseAll' })
      this.lastState = current
      // pauseAll 之后处于暂停的全部任务 = 用户手动暂停的 + 这次被我们暂停的，后者落盘
      const pausedNow = await this.collectPausedGids(rpc)
      if (pausedNow) {
        this.schedulerPaused = new Set([...pausedNow].filter(gid => !this.pausedByUser.has(gid)))
        this.persistSchedulerPaused()
      } else {
        // 读不到就保留上一份记录：分不清时宁可少恢复，也不能把用户手动暂停的任务放行
        logger.warn('[DownloadScheduler] 记录本调度器暂停的任务失败，沿用上一份记录')
      }
      const note = this.pausedByUser.size > 0 ? `（其中 ${this.pausedByUser.size} 个是用户手动暂停，恢复时会保持暂停）` : ''
      logger.info(`[DownloadScheduler] 窗口结束，已暂停全部任务${note}`)
    } catch (err) {
      logger.warn('[DownloadScheduler] pause-all 下发失败，将在一分钟后重试（引擎未运行？）:', err)
    }
  }

  /** 窗口开始：恢复全部，再把用户手动暂停的那些重新暂停回去 */
  private async applyUnpauseAll(
    rpc: ReturnType<typeof activeRpcOptions>,
    current: 'in-window' | 'out-window'
  ): Promise<void> {
    if (this.lastState === null) {
      // 首次对齐（应用启动 / 引擎重启后）：本次运行还没经历过窗口结束，pausedByUser 是空的。
      // 先按"当前暂停 − 本调度器暂停"把用户手动暂停的任务找回来，否则下面的 unpauseAll
      // 会把用户重启前手动暂停的任务一起放行。
      this.pausedByUser = await this.collectUserPausedGids(rpc)
    }
    try {
      await callAria2Rpc({ ...rpc, method: 'aria2.unpauseAll' })
      this.lastState = current
      logger.info('[DownloadScheduler] 窗口开始，已恢复全部任务')
    } catch (err) {
      logger.warn('[DownloadScheduler] unpause-all 下发失败，将在一分钟后重试（引擎未运行？）:', err)
      return
    }
    // 被本调度器暂停的任务至此已全部恢复，记录随之清空并落盘
    this.schedulerPaused = new Set()
    this.persistSchedulerPaused()
    await this.repauseUserPaused(rpc)
  }

  /** 把用户原本手动暂停的任务按回暂停（unpauseAll 是全局的，会一起放行） */
  private async repauseUserPaused(rpc: ReturnType<typeof activeRpcOptions>): Promise<void> {
    for (const gid of this.pausedByUser) {
      try {
        await callAria2Rpc({ ...rpc, method: 'aria2.pause', params: [gid] })
      } catch {
        // 任务已删除 / gid 不存在：无需处理
      }
    }
    if (this.pausedByUser.size > 0) {
      logger.info(`[DownloadScheduler] 已保持 ${this.pausedByUser.size} 个用户手动暂停的任务不被恢复`)
    }
    this.pausedByUser = new Set()
  }

  /**
   * 调度被关闭后把此前暂停的任务恢复回来（保留用户手动暂停的那些）。
   * captureUserPaused 为真时先现读一次用户手动暂停的任务（本次运行没经历过窗口结束的场景）。
   */
  private async resumeBecauseDisabled(
    rpc: ReturnType<typeof activeRpcOptions>,
    captureUserPaused: boolean
  ): Promise<void> {
    if (captureUserPaused) {
      this.pausedByUser = await this.collectUserPausedGids(rpc)
    }
    try {
      await callAria2Rpc({ ...rpc, method: 'aria2.unpauseAll' })
      logger.info('[DownloadScheduler] 定时下载已关闭，已恢复此前因窗口结束而暂停的任务')
    } catch (err) {
      logger.warn('[DownloadScheduler] 关闭调度后恢复任务失败（引擎未运行？）:', err)
      return
    }
    this.schedulerPaused = new Set()
    this.persistSchedulerPaused()
    await this.repauseUserPaused(rpc)
  }

  /** 读取当前处于暂停状态的全部任务 gid；读取失败返回 null */
  private async collectPausedGids(rpc: ReturnType<typeof activeRpcOptions>): Promise<Set<string> | null> {
    try {
      const rows = await callAria2Rpc({
        ...rpc,
        method: 'aria2.tellWaiting',
        params: [0, 1000, ['gid', 'status']]
      })
      return new Set(pickUserPausedGids(rows))
    } catch {
      return null
    }
  }

  /** 当前暂停的任务里由用户手动暂停的那部分（扣除本调度器暂停的）；拿不到就当作没有 */
  private async collectUserPausedGids(rpc: ReturnType<typeof activeRpcOptions>): Promise<Set<string>> {
    const paused = await this.collectPausedGids(rpc)
    if (!paused) {
      logger.warn('[DownloadScheduler] 读取暂停列表失败，本次不区分用户暂停')
      return new Set()
    }
    return new Set([...paused].filter(gid => !this.schedulerPaused.has(gid)))
  }

  /** 调度记录文件路径；目录拿不到时返回 null（本次运行只靠内存记录） */
  private stateFilePath(): string | null {
    const dir = this.stateDir ?? resolveUserDataDir()
    return dir ? path.join(dir, STATE_FILE_NAME) : null
  }

  /** 首次 check() 时读入持久化记录；文件不存在或已损坏都按"没有记录"处理 */
  private ensureStateLoaded(): void {
    if (this.stateLoaded) return
    this.stateLoaded = true
    const file = this.stateFilePath()
    if (!file) return
    try {
      this.schedulerPaused = new Set(readPausedGids(JSON.parse(fs.readFileSync(file, 'utf-8'))))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('[DownloadScheduler] 调度记录读取失败，按没有记录处理:', error)
      }
    }
  }

  /** 写盘：先写临时文件再改名，避免写到一半崩溃留下半截 JSON；写失败不影响本次运行的内存记录 */
  private persistSchedulerPaused(): void {
    const file = this.stateFilePath()
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const temp = `${file}.tmp`
      fs.writeFileSync(temp, JSON.stringify({ schedulerPaused: [...this.schedulerPaused] }), 'utf-8')
      fs.renameSync(temp, file)
    } catch (error) {
      logger.warn('[DownloadScheduler] 调度记录写入失败:', error)
    }
  }
}
