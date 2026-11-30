import { describe, expect, it } from 'vitest'
import {
  CATEGORY_AUTO,
  CATEGORY_GENERAL,
  DEFAULT_CATEGORIES,
  getFileNameHintFromUri,
  mergeCategoryRules,
  resolveBaseDownloadDir,
  resolveCategory,
  resolveDownloadDir
} from './fileCategories'

describe('fileCategories 覆盖率补测', () => {
  it('清洗自定义分类：跳过空项、general 目录清空、非数组扩展名为空', () => {
    const rules = mergeCategoryRules([
      { id: '', dir: 'X', extensions: [] },
      { id: CATEGORY_GENERAL, dir: 'ShouldDisappear', extensions: ['MP4', '.MKV'] },
      { id: 'video', dir: '  Video  ', extensions: 'not-an-array' as never },
      { id: 'custom', dir: '   ', extensions: ['  .TXT  ', ''] , customDir: '   ', name: '  ' },
      { id: 'custom2', extensions: [], customDir: ' D:/x ', name: ' My Name ' }
    ] as never)
    expect(rules[0]).toMatchObject({ id: CATEGORY_GENERAL, dir: '', extensions: ['mp4', 'mkv'] })
    expect(rules.find(r => r.id === 'video')?.extensions).toEqual([])
    expect(rules.find(r => r.id === 'video')?.dir).toBe('Video')
    const custom = rules.find(r => r.id === 'custom')!
    expect(custom.dir).toBe('')
    expect(custom.customDir).toBeUndefined()
    expect(custom.name).toBeUndefined()
    expect(custom.custom).toBe(true)
    expect(rules.find(r => r.id === 'custom2')).toMatchObject({ customDir: 'D:/x', name: 'My Name' })
  })

  it('general 不在首位时移动到首位；缺失时补到首位', () => {
    const reordered = mergeCategoryRules([
      { id: 'video', dir: 'Video', extensions: ['mp4'] },
      { id: CATEGORY_GENERAL, dir: '', extensions: [] }
    ])
    expect(reordered[0].id).toBe(CATEGORY_GENERAL)
    const missing = mergeCategoryRules([{ id: 'video', dir: 'Video', extensions: ['mp4'] }])
    expect(missing[0].id).toBe(CATEGORY_GENERAL)
  })

  it('URL 路径末段为空串时回退为空字符串', () => {
    expect(getFileNameHintFromUri('https://example.com/')).toBe('')
    expect(getFileNameHintFromUri('not a url')).toBe('')
  })

  it('没有 general 规则时 resolveCategory 返回兜底 general', () => {
    const rules = [{ id: 'video', dir: 'Video', extensions: ['mp4'] }]
    expect(resolveCategory('a.zzz', rules)).toEqual({ id: CATEGORY_GENERAL, dir: '', extensions: [] })
    expect(resolveCategory('a.unknown', DEFAULT_CATEGORIES).id).toBe(CATEGORY_GENERAL)
  })

  it('基础下载目录按 下载设置 → 引擎设置 → 空串 回退', () => {
    expect(resolveBaseDownloadDir(undefined)).toBe('')
    expect(resolveBaseDownloadDir({})).toBe('')
    expect(resolveBaseDownloadDir({ download: { defaultDir: 'D:/dl' }, aria2: { downloadDir: 'D:/aria' } })).toBe('D:/dl')
    expect(resolveBaseDownloadDir({ download: { defaultDir: '' }, aria2: { downloadDir: 'D:/aria' } })).toBe('D:/aria')
    expect(resolveBaseDownloadDir({ download: {}, aria2: {} })).toBe('')
  })

  it('resolveDownloadDir 覆盖空目录、智能识别、显式分类与未知分类', () => {
    expect(resolveDownloadDir('', 'auto', 'a.mp4', DEFAULT_CATEGORIES, true)).toBe('')
    expect(resolveDownloadDir('D:/dl', CATEGORY_AUTO, 'a.mp4', DEFAULT_CATEGORIES, false)).toBe('D:/dl')
    expect(resolveDownloadDir('D:/dl', CATEGORY_AUTO, 'a.mp4', DEFAULT_CATEGORIES, true)).toBe('D:/dl/Video')
    expect(resolveDownloadDir('D:/dl', 'music', '', DEFAULT_CATEGORIES, false)).toBe('D:/dl/Music')
    expect(resolveDownloadDir('D:/dl', 'not-exist', 'a.zip', DEFAULT_CATEGORIES, false)).toBe('D:/dl/Compressed')
  })
})
