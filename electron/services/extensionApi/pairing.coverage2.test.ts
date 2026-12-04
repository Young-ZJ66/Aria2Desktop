import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'

const h = vi.hoisted(() => ({
  state: {
    locale: 'zh' as 'zh' | 'en',
    settingsSeq: [] as unknown[],
    settingsCalls: 0,
    body: {} as unknown,
    bodyError: null as Error | null,
    dialogEnabled: true,
    dialogArgs: null as null | Record<string, unknown>,
    dialogResponse: 0,
    /** 为 true 时对话框返回 defaultId（模拟用户直接按回车） */
    dialogFollowDefault: false,
    dialogError: null as Error | null,
    forceOriginAllowed: false
  }
}))

vi.mock('electron', () => ({
  dialog: {
    get showMessageBox() {
      if (!h.state.dialogEnabled) return undefined
      return async (args: Record<string, unknown>) => {
        h.state.dialogArgs = args
        if (h.state.dialogError) throw h.state.dialogError
        return { response: h.state.dialogFollowDefault ? (args.defaultId as number) : h.state.dialogResponse }
      }
    }
  }
}))
vi.mock('../../utils/mainErrorCopy', () => ({ mainError: (locale: string, key: string) => locale + ':' + key }))
vi.mock('../../utils/mainLocaleRuntime', () => ({ runtimeMainLocale: () => h.state.locale }))
vi.mock('../../utils/mainProcessCopy', () => ({
  defaultExtensionName: (locale: string) => (locale === 'en' ? 'Browser extension' : '浏览器扩展'),
  extensionPairingCopy: (locale: string) =>
    locale === 'en'
      ? {
        labelName: 'Name', labelExtensionId: 'Extension ID', labelOrigin: 'Origin', labelVersion: 'Version',
        unknown: 'Unknown', allow: 'Allow (no delete)', allowWithDelete: 'Allow + remove tasks', deleteHint: 'Delete hint: also removes tasks', deny: 'Deny', title: 'Pairing request',
        message: 'Allow this extension?', cannotDo: 'It cannot read the RPC secret.'
      }
      : {
        labelName: '名称', labelExtensionId: '扩展 ID', labelOrigin: '来源', labelVersion: '版本',
        unknown: '未知', allow: '允许（不含删除）', allowWithDelete: '允许并可删除任务', deleteHint: '删除提示：会额外授予移除任务', deny: '拒绝', title: '配对请求',
        message: '允许该扩展连接吗？', cannotDo: '它不能读取 RPC 密钥。'
      }
}))
vi.mock('../../utils/settingsAccessor', () => ({
  getSettingsFresh: () => {
    const seq = h.state.settingsSeq
    const value = seq[Math.min(h.state.settingsCalls, seq.length - 1)]
    h.state.settingsCalls += 1
    return value
  }
}))
vi.mock('./body', () => ({
  readJsonBody: async () => {
    if (h.state.bodyError) throw h.state.bodyError
    return h.state.body
  }
}))
vi.mock('../../utils/extensionApiCore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/extensionApiCore')>()
  return {
    ...actual,
    isExtensionOrigin: (origin: string | undefined) =>
      h.state.forceOriginAllowed ? true : actual.isExtensionOrigin(origin)
  }
})

import { describeGrantedScopes, handlePairingRequest, isExtensionIdAllowed, showPairingDialog } from './pairing'

const CHROME_ID = 'a'.repeat(32)
const ORIGIN = 'chrome-extension://' + CHROME_ID

function makeHost(deps: Record<string, unknown> = {}) {
  const add = vi.fn()
  const host = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    send: vi.fn(),
    store: () => ({ add }) as never,
    apply: vi.fn(),
    deps: { confirmPairing: vi.fn(async () => true), ...deps }
  }
  return { host, add }
}

function makeReq(origin: string | undefined, extraHeaders: Record<string, unknown> = {}, method = 'POST') {
  return { method, headers: { origin, ...extraHeaders } } as unknown as http.IncomingMessage
}

const res = {} as http.ServerResponse

beforeEach(() => {
  h.state.locale = 'zh'
  h.state.settingsSeq = [{ aria2: { secret: 'rpc-secret' } }]
  h.state.settingsCalls = 0
  h.state.body = {}
  h.state.bodyError = null
  h.state.dialogEnabled = true
  h.state.dialogArgs = null
  h.state.dialogResponse = 0
  h.state.dialogFollowDefault = false
  h.state.dialogError = null
  h.state.forceOriginAllowed = false
})

afterEach(() => {
  delete process.env.ARIA2_EXTENSION_ALLOWED_IDS
  delete process.env.ARIA2_EXTENSION_ALLOW_UNLISTED
})

describe('isExtensionIdAllowed', () => {
  it('未配置白名单时放行任意 ID', () => {
    expect(isExtensionIdAllowed('anything', {})).toBe(true)
    expect(isExtensionIdAllowed('', { ARIA2_EXTENSION_ALLOWED_IDS: '   ' })).toBe(true)
  })

  it('按逗号/空格分词并匹配名单', () => {
    const env = { ARIA2_EXTENSION_ALLOWED_IDS: ' abc, def  ghi ' }
    expect(isExtensionIdAllowed('abc', env)).toBe(true)
    expect(isExtensionIdAllowed('def', env)).toBe(true)
    expect(isExtensionIdAllowed('nope', env)).toBe(false)
  })

  it('名单外仅在 ALLOW_UNLISTED=1/true 时放行', () => {
    const base = { ARIA2_EXTENSION_ALLOWED_IDS: 'abc' }
    expect(isExtensionIdAllowed('other', { ...base, ARIA2_EXTENSION_ALLOW_UNLISTED: ' 1 ' })).toBe(true)
    expect(isExtensionIdAllowed('other', { ...base, ARIA2_EXTENSION_ALLOW_UNLISTED: ' TRUE ' })).toBe(true)
    expect(isExtensionIdAllowed('other', { ...base, ARIA2_EXTENSION_ALLOW_UNLISTED: '0' })).toBe(false)
  })
})

describe('describeGrantedScopes', () => {
  it('空列表返回空串', () => {
    expect(describeGrantedScopes([], 'zh')).toBe('')
    expect(describeGrantedScopes([], 'en')).toBe('')
  })

  it('英文用逗号拼接', () => {
    expect(describeGrantedScopes(['download:add', 'tasks:read'], 'en')).toBe(
      'If allowed, the extension can: add downloads, list tasks.'
    )
  })

  it('中文用顿号拼接', () => {
    expect(describeGrantedScopes(['download:add', 'stream:control'], 'zh')).toBe(
      '允许后该扩展可以：添加下载任务、发起流媒体下载。'
    )
  })

  it('未知 locale 回落到中文标签', () => {
    expect(describeGrantedScopes(['download:add'], 'fr' as never)).toBe('允许后该扩展可以：添加下载任务。')
  })

  it('未知 scope 被过滤，全部未知时返回空串', () => {
    expect(describeGrantedScopes(['download:add', 'bogus' as never], 'zh')).toBe('允许后该扩展可以：添加下载任务。')
    expect(describeGrantedScopes(['bogus' as never], 'zh')).toBe('')
  })
})

describe('handlePairingRequest 请求级拒绝', () => {
  it('非 POST 返回 405', async () => {
    const { host } = makeHost()
    await handlePairingRequest(host as never, makeReq(ORIGIN, {}, 'GET'), res)
    expect(host.send).toHaveBeenCalledWith(res, 405, { ok: false, code: 'method_not_allowed', error: 'Method Not Allowed' })
  })

  it('非扩展来源返回 403 pairing_forbidden', async () => {
    const { host } = makeHost()
    await handlePairingRequest(host as never, makeReq('https://example.com'), res)
    expect(host.logger.warn).toHaveBeenCalledWith('拒绝非法的配对请求（来源非浏览器扩展）')
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'pairing_forbidden', error: 'Forbidden' })
  })

  it('未配置 RPC 密钥返回 409 secret_required（英文错误文案）', async () => {
    h.state.locale = 'en'
    h.state.settingsSeq = [{ aria2: { secret: '' } }]
    const { host } = makeHost()
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(host.send).toHaveBeenCalledWith(res, 409, {
      ok: false,
      code: 'secret_required',
      error: 'en:extension.secretRequired'
    })
  })
})

describe('handlePairingRequest 成功与确认链', () => {
  it('body 解析失败按无名称处理，confirmPairingWithInfo 通过后签发默认 scope 并返回默认端口 6800', async () => {
    h.state.bodyError = new Error('bad json')
    h.state.forceOriginAllowed = false
    h.state.settingsSeq = [{ aria2: { secret: 's' } }, undefined]
    const { host, add } = makeHost({ confirmPairingWithInfo: vi.fn(async () => true) })
    await handlePairingRequest(host as never, makeReq(ORIGIN, { 'x-extension-version': ' 1.2.3 ' }), res)

    expect(add).toHaveBeenCalledTimes(1)
    const record = add.mock.calls[0][0]
    expect(record).toEqual(expect.objectContaining({
      scopes: ['download:add', 'tasks:read', 'tasks:control', 'stream:control'],
      extensionId: CHROME_ID,
      extensionName: '浏览器扩展',
      origin: ORIGIN
    }))
    expect(record.token).toMatch(/^ext_[A-Za-z0-9_-]{43}$/)
    expect(host.logger.info).toHaveBeenCalledWith('已允许浏览器扩展配对（浏览器扩展 / ' + CHROME_ID + '）')
    expect(host.apply).toHaveBeenCalledTimes(1)
    expect(host.send).toHaveBeenCalledWith(res, 200, {
      ok: true, token: record.token, scopes: ['download:add', 'tasks:read', 'tasks:control', 'stream:control'], port: 6800, extensionId: CHROME_ID
    })
  })

  it('body 为数组时不取名称；确认框返回拒绝时 403 且不签发 token', async () => {
    h.state.body = ['x']
    const confirm = vi.fn(async () => false)
    const { host, add } = makeHost({ confirmPairingWithInfo: confirm })
    await handlePairingRequest(host as never, makeReq(ORIGIN, { 'x-extension-version': ['1.2.3'] }), res)

    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      name: '浏览器扩展', extensionId: CHROME_ID, origin: ORIGIN, version: ''
    }))
    expect(add).not.toHaveBeenCalled()
    expect(host.logger.warn).toHaveBeenCalledWith('用户拒绝了浏览器扩展的配对请求')
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'pairing_denied', error: 'Denied by user' })
  })

  it('净化 body.name 并返回自定义端口', async () => {
    h.state.body = { name: '  My\n  Extension  ' }
    h.state.settingsSeq = [{ aria2: { secret: 's' } }, { aria2: { secret: 's', port: 8123 } }]
    const confirm = vi.fn(async () => true)
    const { host } = makeHost({ confirmPairingWithInfo: confirm })
    await handlePairingRequest(host as never, makeReq(ORIGIN, { 'x-extension-version': '2.0' }), res)

    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ name: 'My Extension', version: '2.0' }))
    expect(host.send).toHaveBeenCalledWith(res, 200, expect.objectContaining({ port: 8123 }))
  })

  it('没有注入 confirmPairingWithInfo 时使用内置 dialog，response=0 允许', async () => {
    const { host, add } = makeHost()
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(h.state.dialogArgs).toMatchObject({ type: 'question', buttons: ['允许（不含删除）', '允许并可删除任务', '拒绝'], defaultId: 2, cancelId: 2 })
    expect(add).toHaveBeenCalledTimes(1)
    expect(add.mock.calls[0][0].scopes).toEqual(['download:add', 'tasks:read', 'tasks:control', 'stream:control'])
    expect(host.send).toHaveBeenCalledWith(res, 200, expect.objectContaining({ ok: true }))
  })

  it('内置 dialog 直接回车（返回默认按钮）视为拒绝：不签发令牌', async () => {
    // 回车/Esc 走的是 defaultId/cancelId，放行必须是有意识的点击（与 main.ts 的兜底对话框一致）
    h.state.dialogFollowDefault = true
    const { host, add } = makeHost()
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(h.state.dialogArgs).toMatchObject({ buttons: ['允许（不含删除）', '允许并可删除任务', '拒绝'], defaultId: 2, cancelId: 2 })
    expect(add).not.toHaveBeenCalled()
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'pairing_denied', error: 'Denied by user' })
  })

  it('选择「允许并可删除任务」（第二个按钮）时签发含 tasks:delete 的 token 并记录', async () => {
    h.state.dialogResponse = 1
    const { host, add } = makeHost()
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    const record = add.mock.calls[0][0]
    expect(record.scopes).toEqual(['download:add', 'tasks:read', 'tasks:control', 'tasks:delete', 'stream:control'])
    expect(host.logger.info).toHaveBeenCalledWith('已允许浏览器扩展配对（浏览器扩展 / ' + CHROME_ID + '）' + '，含删除权限')
    expect(host.send).toHaveBeenCalledWith(res, 200, expect.objectContaining({ ok: true, token: record.token, scopes: record.scopes }))
  })

  it('确认框第三个按钮及其它返回值一律视为拒绝', async () => {
    for (const response of [2, 99]) {
      h.state.dialogResponse = response
      const { host, add } = makeHost()
      await handlePairingRequest(host as never, makeReq(ORIGIN), res)
      expect(add).not.toHaveBeenCalled()
      expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'pairing_denied', error: 'Denied by user' })
    }
  })

  it('dialog 不可用时回落到 confirmPairing', async () => {
    h.state.dialogEnabled = false
    const confirm = vi.fn(async () => true)
    const { host, add } = makeHost({ confirmPairing: confirm })
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledTimes(1)
  })

  it('dialog 抛错时 warn 并回落 confirmPairing', async () => {
    h.state.dialogError = new Error('no gui')
    const confirm = vi.fn(async () => true)
    const { host, add } = makeHost({ confirmPairing: confirm })
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(host.logger.warn).toHaveBeenCalledWith('扩展配对确认框不可用，回落到旧确认流程:', h.state.dialogError)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledTimes(1)
  })

  it('dialog 抛错且旧确认也抛错时拒绝配对', async () => {
    h.state.dialogError = new Error('no gui')
    const confirm = vi.fn(async () => {
      throw new Error('cancel')
    })
    const { host, add } = makeHost({ confirmPairing: confirm })
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(add).not.toHaveBeenCalled()
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'pairing_denied', error: 'Denied by user' })
  })

  it('白名单拒绝时 403 extension_not_allowed', async () => {
    process.env.ARIA2_EXTENSION_ALLOWED_IDS = 'b'.repeat(32)
    const { host } = makeHost()
    await handlePairingRequest(host as never, makeReq(ORIGIN), res)
    expect(host.logger.warn).toHaveBeenCalledWith('拒绝不在白名单内的扩展配对请求（' + CHROME_ID + '）')
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'extension_not_allowed', error: 'Extension not allowed' })
  })

  it('origin 为 undefined 且白名单放行时成功签发并记录 unknown', async () => {
    h.state.forceOriginAllowed = true
    const { host, add } = makeHost()
    await handlePairingRequest(host as never, makeReq(undefined), res)
    expect(add).toHaveBeenCalledTimes(1)
    expect(host.logger.info).toHaveBeenCalledWith('已允许浏览器扩展配对（浏览器扩展 / unknown）')
    expect(host.send).toHaveBeenCalledWith(res, 200, expect.objectContaining({ ok: true, extensionId: '' }))
  })

  it('origin 为 undefined（模拟通过来源校验）时 extensionId 为空并记录 unknown', async () => {
    h.state.forceOriginAllowed = true
    process.env.ARIA2_EXTENSION_ALLOWED_IDS = 'abc'
    const { host } = makeHost()
    await handlePairingRequest(host as never, makeReq(undefined), res)
    expect(host.logger.warn).toHaveBeenCalledWith('拒绝不在白名单内的扩展配对请求（unknown）')
    expect(host.send).toHaveBeenCalledWith(res, 403, { ok: false, code: 'extension_not_allowed', error: 'Extension not allowed' })
  })
})

describe('showPairingDialog', () => {
  it('英文文案、未知 ID 回落到 Unknown、版本行按需加入', async () => {
    h.state.locale = 'en'
    await showPairingDialog(
      { name: 'Demo', extensionId: '', origin: 'chrome-extension://x', version: '1.2.3' },
      ['download:add']
    )
    const args = h.state.dialogArgs!
    expect(args.buttons).toEqual(['Allow (no delete)', 'Allow + remove tasks', 'Deny'])
    expect(args.defaultId).toBe(2)
    expect(args.cancelId).toBe(2)
    expect(String(args.detail)).toContain('Delete hint: also removes tasks')
    expect(args.title).toBe('Pairing request')
    const detail = String(args.detail)
    expect(detail).toContain('Extension ID：Unknown')
    expect(detail).toContain('Version：1.2.3')
    expect(detail).toContain('If allowed, the extension can: add downloads.')
    expect(detail).toContain('It cannot read the RPC secret.')
    expect(detail.split('\n')).not.toContain('')
  })

  it('非英文 locale 用中文文案，无版本时省略版本行', async () => {
    h.state.locale = 'fr' as never
    await showPairingDialog({ name: '演示', extensionId: 'abc', origin: 'chrome-extension://abc', version: '' })
    const detail = String(h.state.dialogArgs!.detail)
    expect(detail).toContain('扩展 ID：abc')
    expect(detail).not.toContain('版本：')
    expect(detail).toContain('允许后该扩展可以：添加下载任务、查看任务列表、暂停 / 恢复任务、发起流媒体下载。')
  })

  it('默认按钮与取消按钮都是"拒绝"，回车不会授权', async () => {
    h.state.dialogFollowDefault = true
    const allowed = await showPairingDialog({ name: '演示', extensionId: 'abc', origin: 'chrome-extension://abc', version: '' })
    const args = h.state.dialogArgs!
    const denyIndex = (args.buttons as string[]).indexOf('拒绝')
    expect(args.defaultId).toBe(denyIndex)
    expect(args.cancelId).toBe(denyIndex)
    expect(allowed).toBe(false)
  })
})
