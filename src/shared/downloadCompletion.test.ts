import { describe, expect, it } from 'vitest'
import {
  SHUTDOWN_CANCEL_WINDOW_MS, pickLatestCompletedTask,
  evaluateDownloadCompletion,
  shouldCancelPendingShutdown
} from './downloadCompletion'

describe('evaluateDownloadCompletion', () => {
  it('还有活动任务时只做标记，不触发动作', () => {
    expect(evaluateDownloadCompletion({ hadActiveTasks: false, activeCount: 2, waitingCount: 0, isConnected: true, completedCount: 0 }))
      .toBe('mark-active')
  })

  it('暂停的任务在等待队列里（waitingCount > 0）也不能算"全部完成"', () => {
    // 回归用例：旧实现只看 activeTasks 长度，用户暂停最后一个任务就触发关机
    expect(evaluateDownloadCompletion({ hadActiveTasks: true, activeCount: 0, waitingCount: 1, isConnected: true, completedCount: 0 }))
      .toBe('mark-active')
  })

  it('活动与等待都为空、连着引擎且有已完成任务时触发完成动作', () => {
    expect(evaluateDownloadCompletion({ hadActiveTasks: true, activeCount: 0, waitingCount: 0, isConnected: true, completedCount: 3 }))
      .toBe('fire')
  })

  it('用户删掉最后一个活动任务后队列为空、也没有已完成任务，不能算"下载完成"', () => {
    // 回归用例：空队列 ≠ 完成，此时触发关机就是第 38 轮修复之外的第 3 条误触发路径
    expect(evaluateDownloadCompletion({ hadActiveTasks: true, activeCount: 0, waitingCount: 0, isConnected: true, completedCount: 0 }))
      .toBe('ignore')
  })

  it('最后一个任务失败但仍有历史完成任务时，仍按完成处理', () => {
    expect(evaluateDownloadCompletion({ hadActiveTasks: true, activeCount: 0, waitingCount: 0, isConnected: true, completedCount: 1 }))
      .toBe('fire')
  })

  it('连接断开时的空列表是 clearTasks 的结果，不算完成', () => {
    expect(evaluateDownloadCompletion({ hadActiveTasks: true, activeCount: 0, waitingCount: 0, isConnected: false, completedCount: 2 }))
      .toBe('ignore')
  })

  it('从未有过活动任务时空列表不触发（应用刚启动）', () => {
    expect(evaluateDownloadCompletion({ hadActiveTasks: false, activeCount: 0, waitingCount: 0, isConnected: true, completedCount: 0 }))
      .toBe('ignore')
  })
})

describe('shouldCancelPendingShutdown', () => {
  const NOW = 1_000_000

  it('关机倒计时内新增了任务 → 撤销', () => {
    expect(shouldCancelPendingShutdown(NOW - 10_000, NOW, 1)).toBe(true)
  })

  it('超过 60 秒宽限窗口后不再撤销', () => {
    expect(shouldCancelPendingShutdown(NOW - SHUTDOWN_CANCEL_WINDOW_MS - 1, NOW, 1)).toBe(false)
  })

  it('没有挂起的关机（armedAt = 0）时不撤销', () => {
    expect(shouldCancelPendingShutdown(0, NOW, 1)).toBe(false)
  })

  it('没有新增任务时不撤销', () => {
    expect(shouldCancelPendingShutdown(NOW - 10_000, NOW, 0)).toBe(false)
  })
})

describe('pickLatestCompletedTask', () => {
  const completed = [
    { gid: 'old', dir: 'D:/old' },
    { gid: 'b1', dir: 'D:/dl-b' },
    { gid: 'a1', dir: 'D:/dl-a' }
  ]

  it('取完成顺序里最靠后、且仍在列表中的任务（与列表顺序无关）', () => {
    expect(pickLatestCompletedTask(['b1', 'a1'], completed)?.gid).toBe('a1')
    expect(pickLatestCompletedTask(['a1', 'b1'], completed)?.gid).toBe('b1')
  })

  it('最近完成的任务已被删掉时，退回本批次里次新的任务', () => {
    const left = completed.filter(task => task.gid !== 'a1')
    expect(pickLatestCompletedTask(['b1', 'a1'], left)?.gid).toBe('b1')
  })

  it('本批次任务都不在列表里时返回 undefined，不会挑到别的批次的任务', () => {
    expect(pickLatestCompletedTask(['x9'], completed)).toBeUndefined()
    expect(pickLatestCompletedTask([], completed)).toBeUndefined()
  })
})
