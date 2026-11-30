import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { useSettingSchema } from './useSettingSchema'
import type { SettingSchema } from '@/types/settingSchema'

describe('useSettingSchema 覆盖率补测', () => {
  it('number 空串与越界值走默认值及 clamp 两侧', () => {
    const schema: SettingSchema = {
      fields: [
        { key: 'minOnly', aria2Key: 'min-only', type: 'number', default: 5, min: 10 },
        { key: 'maxOnly', aria2Key: 'max-only', type: 'number', default: 5, max: 3 },
        { key: 'normal', aria2Key: 'normal', type: 'number', default: 7 }
      ]
    }
    const form = reactive<Record<string, unknown>>({ minOnly: 0, maxOnly: 0, normal: 0 })
    const { applyOptions } = useSettingSchema(schema, form)
    applyOptions({ 'min-only': '', 'max-only': '', normal: '' } as never)
    expect(form).toMatchObject({ minOnly: 10, maxOnly: 3, normal: 7 })
    applyOptions({ 'min-only': '1', 'max-only': '9', normal: '2' } as never)
    expect(form).toMatchObject({ minOnly: 10, maxOnly: 3, normal: 2 })
  })

  it('size 字段无 unit 时按 M 处理，缺失与越界都 clamp', () => {
    const schema: SettingSchema = {
      fields: [
        { key: 'noUnit', aria2Key: 'no-unit', type: 'size', default: 2, min: 1, max: 4 },
        { key: 'noDefault', aria2Key: 'no-default', type: 'size' }
      ]
    }
    const form = reactive<Record<string, unknown>>({ noUnit: 0, noDefault: 9 })
    const { applyOptions, toOptions, defaults } = useSettingSchema(schema, form)
    applyOptions({ 'no-unit': '10M' } as never)
    expect(form.noUnit).toBe(4)
    applyOptions({ 'no-unit': '0M' } as never)
    expect(form.noUnit).toBe(1)
    form.noUnit = 4
    form.noDefault = 3
    expect(toOptions()).toEqual({ 'no-unit': '4M', 'no-default': '3M' })
    expect(defaults()).toEqual({ noUnit: 2, noDefault: 0 })
  })

  it('string/select 空值时回退默认值', () => {
    const schema: SettingSchema = {
      fields: [
        { key: 's', aria2Key: 's', type: 'string', default: 'd' },
        { key: 'sel', aria2Key: 'sel', type: 'select', default: 'auto' }
      ]
    }
    const form = reactive<Record<string, unknown>>({ s: '', sel: '' })
    const { applyOptions } = useSettingSchema(schema, form)
    applyOptions({ s: '', sel: '' } as never)
    expect(form).toEqual({ s: 'd', sel: 'auto' })
  })
})
