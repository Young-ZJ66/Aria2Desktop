import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 插件宿主是独立 worker：这里复用假 parentPort 驱动真实入口，补齐 finally 桥、
// notify 空参数、api-response 缺省错误与 exports 回退等未覆盖分支。

type Outgoing = { type: string; [key: string]: unknown }

interface FakePort {
  postMessage: (message: Outgoing) => void
  on: (event: 'message', listener: (event: { data: unknown }) => void) => void
}

let sent: Outgoing[] = []
let dispatch: (message: unknown) => void = () => {}

function installPort(): FakePort {
  return {
    postMessage: (message) => { sent.push(message) },
    on: (_event, listener) => {
      dispatch = (message) => listener({ data: message })
    }
  }
}

async function loadHost(): Promise<void> {
  vi.resetModules()
  sent = []
  Object.defineProperty(process, 'parentPort', { value: installPort(), configurable: true })
  await import('../workers/pluginHost')
}

function messagesOf(type: string): Outgoing[] {
  return sent.filter(message => message.type === type)
}

function last(type: string): Outgoing | undefined {
  const list = messagesOf(type)
  return list[list.length - 1]
}

function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

const manifest = { id: 'com.test.plugin', name: 'Test', version: '1.0.0', main: 'index.js' }

function load(code: string): Outgoing | undefined {
  dispatch({ type: 'load', pluginId: 'com.test.plugin', manifest, code })
  return last('loaded')
}

describe('插件宿主补测：thenable finally 与边界消息', () => {
  beforeEach(async () => {
    await loadHost()
  })

  afterEach(() => {
    delete (process as unknown as Record<string, unknown>).parentPort
    vi.restoreAllMocks()
  })

  it('插件的 thenable 支持 finally，在 API 完成后收到回调', async () => {
    load(`
      module.exports = {
        onActivate() {
          aria2.getGlobalStat().finally(function () { notify.send('finally', 'done') })
        }
      }
    `)
    await flush()
    const api = last('api')
    expect(api?.method).toBe('aria2.getGlobalStat')
    dispatch({ type: 'api-response', id: api?.id, ok: true, value: { downloadSpeed: '1' } })
    await vi.waitFor(() => expect(messagesOf('notify')).toHaveLength(1))
    expect(messagesOf('notify')[0]).toMatchObject({ title: 'finally', body: 'done' })
  })

  it('notify.send 缺省 body 时按空字符串发送', async () => {
    load(`
      module.exports = {
        onActivate() {
          notify.send('只有标题')
        }
      }
    `)
    await vi.waitFor(() => expect(messagesOf('notify')).toHaveLength(1))
    expect(messagesOf('notify')[0]).toMatchObject({ title: '只有标题', body: '' })
  })

  it('api-response 失败且无 error 文本时使用默认错误信息', async () => {
    load(`
      module.exports = {
        onActivate() {
          aria2.pause('g1').catch(function (error) { notify.send('失败', error.message) })
        }
      }
    `)
    await flush()
    const api = last('api')
    dispatch({ type: 'api-response', id: api?.id, ok: false })
    await vi.waitFor(() => expect(messagesOf('notify')).toHaveLength(1))
    expect(messagesOf('notify')[0].body).toBe('Plugin API call failed')
  })

  it('module.exports 为空时回退到 sandbox.exports 导出的实例', async () => {
    load(`
      module.exports = null
      exports.onActivate = function () { notify.send('exports', 'ok') }
    `)
    await vi.waitFor(() => expect(messagesOf('notify')).toHaveLength(1))
    expect(messagesOf('notify')[0]).toMatchObject({ title: 'exports', body: 'ok' })
  })

  it('aria2.addUri 不传 options 时使用空对象', async () => {
    load(`
      module.exports = {
        onActivate() {
          aria2.addUri(['http://example.test/file.zip'])
        }
      }
    `)
    await flush()
    const api = last('api')
    expect(api).toMatchObject({ method: 'aria2.addUri', args: [['http://example.test/file.zip'], {}] })
  })

  it('notify.send 的 title 与 body 都为 undefined 时都退化为空字符串', async () => {
    load(`
      module.exports = {
        onActivate() {
          notify.send(undefined, undefined)
        }
      }
    `)
    await vi.waitFor(() => expect(messagesOf('notify')).toHaveLength(1))
    expect(messagesOf('notify')[0]).toMatchObject({ title: '', body: '' })
  })

  it('插件沙箱抛出的 Error 跨 realm 时按 String 序列化', async () => {
    load(`
      module.exports = {
        onActivate() {
          var error = new Error('只有消息')
          error.stack = ''
          throw error
        }
      }
    `)
    await vi.waitFor(() => expect(messagesOf('activate-error')).toHaveLength(1))
    expect(String(messagesOf('activate-error')[0].error)).toBe('Error: 只有消息')
  })

  it('插件 thenable 的 catch 分支拿到拒绝原因并继续链式调用', async () => {
    load(`
      module.exports = {
        onActivate() {
          aria2.remove('g-missing')
            .catch(function (error) { notify.send('caught', error.message); return { recover: true } })
            .then(function (value) { notify.send('after', String(value.recover)) })
        }
      }
    `)
    await flush()
    const api = last('api')
    dispatch({ type: 'api-response', id: api?.id, ok: false, error: '移除失败' })
    await vi.waitFor(() => expect(messagesOf('notify')).toHaveLength(2))
    expect(messagesOf('notify').map(m => m.body)).toEqual(['移除失败', 'true'])
  })
})
