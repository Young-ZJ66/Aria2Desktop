import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Aria2Task } from '@/types/aria2'
import i18n from '@/i18n'

const removePersistedTask = vi.fn()
const removeTaskTime = vi.fn()
vi.mock('./taskPersistenceService', () => ({ taskPersistenceService: { removePersistedTask: (gid: string) => removePersistedTask(gid) } }))
vi.mock('./taskTimeService', () => ({ taskTimeService: { removeTaskTime: (gid: string) => removeTaskTime(gid) } }))

const { completedTaskDeleteService } = await import('./completedTaskDeleteService')

function task(patch: Partial<Aria2Task> = {}): Aria2Task {
  return { gid: 'gid-1', status: 'complete', dir: 'D:/Downloads', files: [], ...patch } as unknown as Aria2Task
}

let deleteFiles: ReturnType<typeof vi.fn>

beforeEach(() => {
  deleteFiles = vi.fn(async () => ({ success: true, results: [] }))
  vi.stubGlobal('window', { electronAPI: { deleteFiles } })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('completedTaskDeleteService coverage2：路径与删除边界', () => {
  it('空路径文件被跳过，删除文件时没有可删路径也不报错', async () => {
    const result = await completedTaskDeleteService.deleteCompletedTask(task({ files: [{ path: '   ' }, { path: '' }] as never }), true)
    expect(result.success).toBe(true)
    expect(deleteFiles).not.toHaveBeenCalled()
  })

  it('Windows 目录尾部分隔符与相对路径拼出正确路径', async () => {
    const result = await completedTaskDeleteService.deleteCompletedTask(task({
      dir: 'D:\\Downloads\\',
      files: [{ path: 'sub/movie.mkv' }] as never
    }), true)
    expect(result.success).toBe(true)
    expect(deleteFiles).toHaveBeenCalledWith(
      ['D:\\Downloads\\sub\\movie.mkv', 'D:\\Downloads\\sub\\movie.mkv.aria2'],
      'D:\\Downloads\\'
    )
  })

  it('无目录的纯相对路径按 POSIX 规范化', async () => {
    const result = await completedTaskDeleteService.deleteCompletedTask(task({
      dir: '',
      files: [{ path: 'dir//file.txt' }] as never
    }), true)
    expect(result.success).toBe(true)
    expect(deleteFiles).toHaveBeenCalledWith(['dir/file.txt', 'dir/file.txt.aria2'], '')
  })

  it('单文件失败且无 error 时使用 common.unknown 文案', async () => {
    deleteFiles.mockResolvedValueOnce({ success: true, results: [{ success: false, path: 'D:/a' }] })
    const result = await completedTaskDeleteService.deleteCompletedTask(task({ files: [{ path: 'D:/a' }] as never }), true)
    expect(result.success).toBe(false)
    expect(result.errors[0]).toContain(i18n.global.t('common.unknown'))
  })

  it('整体删除失败且无 error 时使用 common.unknown 文案', async () => {
    deleteFiles.mockResolvedValueOnce({ success: false })
    const result = await completedTaskDeleteService.deleteCompletedTask(task({ files: [{ path: 'D:/a' }] as never }), true)
    expect(result.success).toBe(false)
    expect(result.errors[0]).toContain(i18n.global.t('common.unknown'))
  })

  it('删除文件抛非 Error 时字符串化', async () => {
    deleteFiles.mockRejectedValueOnce('delete-raw')
    const result = await completedTaskDeleteService.deleteCompletedTask(task({ files: [{ path: 'D:/a' }] as never }), true)
    expect(result.success).toBe(false)
    expect(result.errors.join(' ')).toContain('delete-raw')
  })

  it('getTaskFilePaths 会跳过 selected=false 并追加 .aria2', () => {
    const paths = completedTaskDeleteService.getTaskFilePaths(task({
      files: [
        { path: 'D:/Downloads/a.mp4', selected: 'false' } as never,
        { path: 'D:/Downloads/b.mp4', selected: 'true' } as never
      ]
    }))
    expect(paths).toEqual(['D:\\Downloads\\b.mp4', 'D:\\Downloads\\b.mp4.aria2'])
  })
})
