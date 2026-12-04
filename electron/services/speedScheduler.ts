/**
 * 下载速度调度服务
 * 按星期几/时间段自动切换 Aria2 限速设置。
 * 每分钟检查一次当前时间是否匹配某条规则，匹配时通过 RPC 应用限速。
 */

import { callAria2Rpc } from '../utils/aria2Rpc'
import {
  matchesSpeedRule,
  formatClockTime,
  buildSpeedLimitOptions,
  buildSpeedRestoreOptions,
  LIMIT_UNLIMITED
} from '../utils/speedRule'
import { getSettingsFresh } from '../utils/settingsAccessor'
import { activeRpcOptions } from '../utils/activeRpcConfig'
import { createLogger } from '../utils/logger'
import type { SpeedScheduleRule } from '../types/store'

// 本文件日志文案自带 [SpeedScheduler] 前缀（历史风格），故 scope 传空避免前缀重复
const logger = createLogger('')

/** 检查间隔（1 分钟） */
const CHECK_INTERVAL_MS = 60 * 1000

export class SpeedScheduler {
  private timer: NodeJS.Timeout | null = null
  private lastAppliedRuleName: string | null = null
  /**
   * 当前生效规则下发过的上传限速（0 表示没下发）。
   * 记它是为了"只回滚自己改过的项"：上传限速不在本功能的 UI 里，
   * 回滚时若一律写 0，会把用户单独配置的最大上传速度一起抹掉。
   */
  private appliedUploadLimit = 0
  /** 正在下发中的规则名：避免 RPC 未返回时每分钟重复发同一指令 */
  private applyingRuleName: string | null = null
  /** 清除限速的 RPC 正在路上：此时不能下发新规则，两条 changeGlobalOption 乱序到达会互相覆盖 */
  private clearingLimit = false

  /** 注：本类不再持有 store —— settings 读取统一走 utils/settingsAccessor */
  constructor() {}

  /** 启动调度器 */
  start(): void {
    this.clearTimer()
    this.check()
    this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS)
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * 引擎（重新）启动后重新下发当前规则的限速。
   *
   * aria2 的全局选项只活在进程内存里：引擎重启后 `max-overall-download-limit`
   * 回到 aria2.conf 里的值（通常是不限速）。而本调度器为了省 RPC，按"规则名没变
   * 就不重复下发"工作 —— 于是重启之后整个规则窗口都不会再限速，用户以为调度还在。
   * 这里清掉记忆再检查一次，让限速落到新进程上。
   */
  reapply(): void {
    this.lastAppliedRuleName = null
    this.appliedUploadLimit = 0
    // 引擎重启时上一条指令可能还卡在旧进程的 Promise 上：强制重发，不能被 applying 标记拦住
    this.applyingRuleName = null
    this.check(true)
  }

  /**
   * 停止调度器。
   *
   * 关掉调度（含用户停用功能、应用退出）时必须把本调度器下发过的限速清掉：
   * 否则 aria2 进程会带着上一次的 max-overall-download-limit 一直跑，
   * 用户在设置页看到"调度已关闭"，下载却仍然是几十 KB/s。
   */
  stop(): void {
    this.clearTimer()
    // 清除失败时保留记忆：下次 start()/check() 会再试一次，而不是把限速留在引擎里
    void this.clearLimit(activeRpcOptions())
  }

  /** 立即检查并应用匹配的规则。force=true 时忽略"同一规则已下发"的去重（用于引擎重启后重放） */
  check(force = false): void {
    // 直读：下面要拿 secret 做 RPC 鉴权，拿到过期密钥会导致限速指令下发失败
    const settings = getSettingsFresh()
    const rpc = activeRpcOptions(settings)
    const schedule = settings.speedSchedule

    if (!schedule?.enabled || !schedule.rules?.length) {
      // 功能被停用/规则被删空时也要回滚，而不是简单 return 把限速留在引擎里
      if (this.lastAppliedRuleName) void this.clearLimit(rpc)
      return
    }

    const now = new Date()
    const currentDay = now.getDay()
    const currentTime = formatClockTime(now)

    for (const rule of schedule.rules) {
      if (matchesSpeedRule(rule, currentDay, currentTime)) {
        if (force || (this.lastAppliedRuleName !== rule.name && this.applyingRuleName !== rule.name)) {
          this.applyLimit(rule, rpc)
        }
        return
      }
    }

    // 无规则匹配：如果之前有限速规则在生效，清除限速（失败时保留记忆，下一分钟重试）
    if (this.lastAppliedRuleName) void this.clearLimit(rpc)
  }

  /** 通过 RPC 应用限速（成功后才记为已生效，失败下一分钟自动重试） */
  private applyLimit(
    rule: SpeedScheduleRule,
    rpc: ReturnType<typeof activeRpcOptions>
  ): void {
    // 上一条规则的清除还在路上：等它结束后的下一轮检查再下发（含 reapply 的强制下发）
    if (this.clearingLimit) return

    const options = buildSpeedLimitOptions(rule)
    // 上一条规则下发过上传限速、而这条规则不带上传限速时，changeGlobalOption 不会碰上传限速，
    // 那条旧值会一直留在引擎里（窗口结束后的清除只回滚"当前规则"下发过的项）。
    // 切换的这条指令顺带把它恢复为不限速；只回滚本调度器自己下发过的值。
    if (
      this.lastAppliedRuleName !== rule.name &&
      this.appliedUploadLimit > 0 &&
      !('max-overall-upload-limit' in options)
    ) {
      options['max-overall-upload-limit'] = LIMIT_UNLIMITED
    }
    const uploadLimit = Number(options['max-overall-upload-limit'] ?? 0)
    this.applyingRuleName = rule.name

    logger.info(`[SpeedScheduler] Applying rule "${rule.name}":`, options)
    callAria2Rpc({ ...rpc, method: 'aria2.changeGlobalOption', params: [options] })
      .then(() => {
        // 只有真的下发成功才记下来，清除时会按这个值决定要不要把上传限速一并回滚
        this.lastAppliedRuleName = rule.name
        this.appliedUploadLimit = uploadLimit
      })
      .catch(err => {
        logger.warn('[SpeedScheduler] Failed to apply speed limit:', err)
        // 失败不改 lastAppliedRuleName / appliedUploadLimit：引擎里仍是上一条规则下发的限速，
        // 记住它下一轮检查才会重试、窗口结束时也才能把上传限速一并回滚
      })
      .finally(() => {
        if (this.applyingRuleName === rule.name) this.applyingRuleName = null
      })
  }

  /**
   * 清除限速（只把本调度器改过的项恢复为无限制）。
   *
   * 只有引擎确认清除成功才忘掉"哪条规则在生效"：清除失败时记忆保留，
   * 下一分钟检查会再试一次。早先的实现发出指令就把记忆清空，一次失败的清除
   * 会让限速一直留在引擎里，直到下一条规则生效或引擎重启。
   *
   * @returns 是否已确认清除成功（没有需要清除的规则时也为 true）
   */
  private clearLimit(rpc: ReturnType<typeof activeRpcOptions>): Promise<boolean> {
    const ruleName = this.lastAppliedRuleName
    if (!ruleName) return Promise.resolve(true)
    // 已经有一条清除指令在路上：不重复发送，它的结果会更新记忆
    if (this.clearingLimit) return Promise.resolve(false)

    const options = buildSpeedRestoreOptions(this.appliedUploadLimit)
    logger.info('[SpeedScheduler] Clearing speed limit (no rule matched)', options)
    this.clearingLimit = true
    return callAria2Rpc({ ...rpc, method: 'aria2.changeGlobalOption', params: [options] })
      .then(() => {
        // 清除期间若已切换到别的规则，引擎里的限速属于那条规则，不能一并忘掉
        if (this.lastAppliedRuleName === ruleName) {
          this.lastAppliedRuleName = null
          this.appliedUploadLimit = 0
        }
        return true
      })
      .catch(err => {
        logger.warn('[SpeedScheduler] Failed to clear speed limit:', err)
        return false
      })
      .finally(() => {
        this.clearingLimit = false
      })
  }
}
