import { describe, expect, it } from 'vitest'
import { parseAria2Options } from './aria2OptionParser'

describe('parseAria2Options', () => {
  it('原样保留字符串与字符串数组选项', () => {
    expect(parseAria2Options({ dir: 'D:/Downloads', header: ['A: 1', 'B: 2'] })).toEqual({
      dir: 'D:/Downloads',
      header: ['A: 1', 'B: 2']
    })
  })

  it('按 omitKeys 剔除指定键（重试时 aria2 不允许带 gid）', () => {
    expect(parseAria2Options({ gid: 'g1', out: 'a.zip' }, ['gid'])).toEqual({ out: 'a.zip' })
  })

  it('数字与布尔按 aria2 的字符串语义归一化', () => {
    expect(parseAria2Options({ split: 16, continue: true })).toEqual({ split: '16', continue: 'true' })
  })

  it('数组里混入的非字符串项被过滤，全是脏数据时整项丢弃', () => {
    expect(parseAria2Options({ header: ['A: 1', 42, null], empty: [null] })).toEqual({ header: ['A: 1'] })
  })

  it('对象、null、undefined 等无法表达的值被丢弃，其余照常保留', () => {
    expect(parseAria2Options({ nested: { a: 1 }, none: null, undef: undefined, ok: 'yes' })).toEqual({ ok: 'yes' })
  })

  it('非对象输入返回空选项表', () => {
    expect(parseAria2Options(null)).toEqual({})
    expect(parseAria2Options(undefined)).toEqual({})
    expect(parseAria2Options('dir=D:/Downloads')).toEqual({})
    expect(parseAria2Options(['dir'])).toEqual({})
  })
})
