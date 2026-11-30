import { describe, expect, it } from 'vitest'
import { sanitizeSettingsInput } from './ipcInputValidation'

/**
 * 这些用例专门补「可选字段缺省」分支：完整设置用例走的是每个字段都存在的一侧，
 * 而真实渲染层保存的设置经常只带部分字段。缺省时不应凭空生成键，也不能整包拒绝。
 */
describe('sanitizeSettingsInput 可选字段缺省分支', () => {
  it('空设置返回空对象', () => {
    expect(sanitizeSettingsInput({})).toEqual({})
  })

  it('queue 只给空对象时保持空对象', () => {
    expect(sanitizeSettingsInput({ queue: {} })).toEqual({ queue: {} })
  })

  it('aria2 只给空对象时保持空对象', () => {
    expect(sanitizeSettingsInput({ aria2: {} })).toEqual({ aria2: {} })
  })

  it('download 只给空对象时保持空对象', () => {
    expect(sanitizeSettingsInput({ download: {} })).toEqual({ download: {} })
  })

  it('category 只给 autoClassify 时不补 categories', () => {
    expect(sanitizeSettingsInput({ category: { autoClassify: true } })).toEqual({ category: { autoClassify: true } })
  })

  it('bt 只给 upnpEnabled 时不补其它键', () => {
    expect(sanitizeSettingsInput({ bt: { upnpEnabled: false } })).toEqual({ bt: { upnpEnabled: false } })
  })

  it('bt 为空对象时保留空对象', () => {
    expect(sanitizeSettingsInput({ bt: {} })).toEqual({ bt: {} })
  })

  it('completionRules 的 condition.status 接受 complete 与 error', () => {
    const result = sanitizeSettingsInput({
      completionRules: [
        { id: 'c1', name: '完成', enabled: true, actions: [], condition: { status: 'complete' } },
        { id: 'c2', name: '失败', enabled: true, actions: [], condition: { status: 'error' } }
      ]
    })
    expect(result.completionRules?.map(rule => rule.condition?.status)).toEqual(['complete', 'error'])
  })

  it('taskTemplates 的最小条目只保留 id/name', () => {
    expect(sanitizeSettingsInput({ taskTemplates: [{ id: 't1', name: '模板' }] })).toEqual({
      taskTemplates: [{ id: 't1', name: '模板' }]
    })
  })

  it('completionRules 的 notify 动作省略 title/body', () => {
    expect(sanitizeSettingsInput({
      completionRules: [{ id: 'r1', name: '规则', enabled: true, actions: [{ type: 'notify' }] }]
    })).toEqual({
      completionRules: [{ id: 'r1', name: '规则', enabled: true, actions: [{ type: 'notify' }] }]
    })
  })

  it('completionRules 的 webhook 动作只保留 url', () => {
    expect(sanitizeSettingsInput({
      completionRules: [{ id: 'r2', name: '规则', enabled: false, actions: [{ type: 'webhook', url: 'https://example.com/hook' }] }]
    })).toEqual({
      completionRules: [{ id: 'r2', name: '规则', enabled: false, actions: [{ type: 'webhook', url: 'https://example.com/hook' }] }]
    })
  })

  it('completionRules 的 extract/move/rename/open 动作都能缺省可选字段', () => {
    expect(sanitizeSettingsInput({
      completionRules: [{
        id: 'r3', name: '规则', enabled: true,
        actions: [
          { type: 'extract' },
          { type: 'move', targetDir: 'D:/out' },
          { type: 'rename', pattern: '{name}' },
          { type: 'open' }
        ]
      }]
    })).toEqual({
      completionRules: [{
        id: 'r3', name: '规则', enabled: true,
        actions: [
          { type: 'extract' },
          { type: 'move', targetDir: 'D:/out' },
          { type: 'rename', pattern: '{name}' },
          { type: 'open' }
        ]
      }]
    })
  })

  it('webConsole 省略 tokens/allowedIps/TLS/trustProxy 时不补键', () => {
    expect(sanitizeSettingsInput({ webConsole: { enabled: false } })).toEqual({ webConsole: { enabled: false } })
  })

  it('pluginMarket 省略 registryUrl/developerMode 时不补键', () => {
    expect(sanitizeSettingsInput({ pluginMarket: { enabled: true } })).toEqual({ pluginMarket: { enabled: true } })
  })

  it('aria2 只给 host/port 时不补协议等键', () => {
    expect(sanitizeSettingsInput({ aria2: { host: '127.0.0.1', port: 6800 } })).toEqual({ aria2: { host: '127.0.0.1', port: 6800 } })
  })

  it('download 只给 recentSaveDirs 为空数组时保留空数组', () => {
    expect(sanitizeSettingsInput({ download: { recentSaveDirs: [] } })).toEqual({ download: { recentSaveDirs: [] } })
  })

  it('connectionProfiles 为空数组时保留', () => {
    expect(sanitizeSettingsInput({ connectionProfiles: [] })).toEqual({ connectionProfiles: [] })
  })
})
