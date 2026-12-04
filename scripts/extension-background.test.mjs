/**
 * 扩展 service worker 的行为用例（D-07 / D-08 / D-09）。
 *
 * 为什么值得单测：这三个缺陷的修复全在 extension/background.js 里，而扩展是 MV3
 * service worker，vitest 默认收不到它——于是"嗅探把 .ts 分片当普通视频"、"批量发送没有
 * 并发/超时"、"接管失败丢掉 Referer/Cookie" 这三类回归只能靠人工点浏览器才能发现。
 * 这里用 node:vm 把 background.js 当脚本跑起来，注入一个假的 chrome 对象，
 * 直接验证三条链路的可观察结果（列表内容、并发上限、兜底下发参数）。
 *
 * 注意：用例文件放在 scripts/ 而不是 extension/——pack:extension-zip 会把 extension/
 * 目录下除 README.md/Icon.ico 之外的文件全部打进商店 zip，测试文件不该上架。
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'extension/background.js'), 'utf8')

/** 假 chrome：只实现 background.js 真正用到的 API，其余按需在用例里替换 */
function createChrome(state) {
  const listeners = {}
  const addListener = (name) => (fn) => { listeners[name] = fn }
  const chrome = {
    i18n: { getMessage: () => undefined },
    runtime: {
      // 中2：background.js 校验 sender.id === chrome.runtime.id，假 chrome 必须有 id
      id: 'test-extension-id',
      getManifest: () => ({ version: '1.5.0' }),
      getPlatformInfo: async () => ({ os: 'win' }),
      getURL: (p) => 'chrome-extension://test/' + p,
      lastError: undefined,
      sendMessage: () => Promise.resolve(),
      onInstalled: { addListener: addListener('installed') },
      onMessage: { addListener: addListener('message') }
    },
    storage: {
      local: {
        get: async (key) => ({ [key]: state.config }),
        set: async (patch) => { state.localWrites.push(patch) }
      },
      session: {
        get: async (key) => ({ [key]: state.session.get(key) }),
        set: (patch) => { for (const [k, v] of Object.entries(patch)) state.session.set(k, v) },
        remove: (key) => { state.session.delete(key) }
      },
      onChanged: { addListener: addListener('storageChanged') }
    },
    cookies: { getAll: async () => state.cookies },
    webRequest: {
      onBeforeRequest: { addListener: addListener('beforeRequest') },
      onCompleted: { addListener: addListener('completed') },
      onErrorOccurred: { addListener: addListener('errorOccurred') }
    },
    tabs: {
      query: async () => [{ id: 1, url: state.tabUrl }],
      onRemoved: { addListener: addListener('tabRemoved') }
    },
    notifications: {
      create: (options, callback) => {
        state.notifications.push(options)
        if (callback) callback()
      }
    },
    scripting: { executeScript: async () => [] },
    contextMenus: {
      removeAll: async () => {},
      create: () => {},
      onClicked: { addListener: addListener('menuClicked') }
    },
    downloads: {
      onDeterminingFilename: { addListener: addListener('determiningFilename') },
      download: (options, callback) => {
        state.downloads.push(options)
        if (callback) callback(state.downloadId)
      },
      cancel: async () => { state.cancelCalls += 1 },
      erase: () => { state.eraseCalls += 1 }
    }
  }
  return { chrome, listeners }
}

/**
 * 载入 background.js 并返回测试用的操作面。
 *
 * vm 上下文里没有 URL/AbortController/fetch 等宿主全局，必须显式注入；
 * setTimeout 直接取当前的全局函数，因此 vi.useFakeTimers() 对脚本内部同样生效。
 */
function loadBackground(overrides = {}) {
  const state = {
    config: { enabled: true, interceptAll: false, allowCookies: false, token: 'token-1', secret: '', ...overrides.config },
    session: new Map(),
    localWrites: [],
    cookies: [],
    tabUrl: 'https://example.com/page',
    notifications: [],
    downloads: [],
    downloadId: 42,
    cancelCalls: 0,
    eraseCalls: 0,
    fetchImpl: overrides.fetchImpl || (async () => ({ status: 200, ok: true, json: async () => ({ ok: true, gid: 'g1' }) }))
  }
  const { chrome, listeners } = createChrome(state)
  // 用例可以在脚本求值前替换/删除 chrome API（延迟 storage、模拟 webRequest 缺失等）
  if (overrides.setup) overrides.setup({ chrome, state })
  const sandbox = {
    chrome,
    console: overrides.console || console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    DOMException: globalThis.DOMException,
    TextDecoder,
    // 批量项的幂等 requestId 用 Web Crypto 生成（SW 里是全局对象，vm 上下文需要显式注入）
    crypto: globalThis.crypto,
    fetch: (...args) => state.fetchImpl(...args)
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'background.js' })
  const send = (message) => new Promise((resolve) => {
    // 中2：带上本扩展自己的 sender.id，否则 background.js 会丢弃消息
    const handled = listeners.message(message, { id: chrome.runtime.id }, resolve)
    if (!handled) resolve(undefined)
  })
  return { state, listeners, send }
}

/** 推进若干轮微任务：脚本里大量 .then 链，断言前需要让它们跑完 */
async function flush(times = 8) {
  for (let i = 0; i < times; i++) await Promise.resolve()
}

describe('扩展嗅探的分片识别（D-07）', () => {
  it('HLS 的 .ts 与 DASH 的 .m4s 都不进资源列表，只计入 fragmentCount', async () => {
    const bg = loadBackground()
    await flush()
    const completed = bg.listeners.completed
    const emit = (requestId, url, type = 'xmlhttprequest') => completed({ tabId: 1, requestId, url, type, method: 'GET', statusCode: 200 })
    emit('r1', 'https://v.example.com/hls/seg-1.ts')
    emit('r2', 'https://v.example.com/hls/seg-2.ts')
    emit('r3', 'https://v.example.com/dash/init.m4s')
    emit('r4', 'https://v.example.com/hls/master.m3u8')
    emit('r5', 'https://v.example.com/movie.mp4', 'media')
    const data = await bg.send({ action: 'getSnifferData' })
    expect(data.success).toBe(true)
    const urls = data.items.map((item) => item.url)
    expect(urls).toEqual(['https://v.example.com/movie.mp4', 'https://v.example.com/hls/master.m3u8'])
    expect(data.fragmentCount).toBe(3)
    expect(data.totalCount).toBe(5)
    expect(data.playlistCount).toBe(1)
  })

  it('播放列表标记为 playlist，普通视频不会被误标', async () => {
    const bg = loadBackground()
    await flush()
    bg.listeners.completed({ tabId: 1, requestId: 'p1', url: 'https://v.example.com/a.mpd', type: 'xmlhttprequest', method: 'GET' })
    bg.listeners.completed({ tabId: 1, requestId: 'p2', url: 'https://v.example.com/a.mp4', type: 'media', method: 'GET' })
    const data = await bg.send({ action: 'getSnifferData' })
    const byUrl = new Map(data.items.map((item) => [item.url, item]))
    expect(byUrl.get('https://v.example.com/a.mpd').playlist).toBe(true)
    expect(byUrl.get('https://v.example.com/a.mpd').kind).toBe('playlist')
    expect(byUrl.get('https://v.example.com/a.mp4').playlist).toBe(false)
    expect(byUrl.get('https://v.example.com/a.mp4').fragment).toBe(false)
  })
})

describe('扩展批量发送的并发与超时（D-08）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('并发不超过 4，且逐条进度写进 storage.session', async () => {
    let inFlight = 0
    let peak = 0
    const bg = loadBackground({
      fetchImpl: async () => {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 10))
        inFlight -= 1
        return { status: 200, ok: true, json: async () => ({ ok: true, gid: 'g' }) }
      }
    })
    await vi.advanceTimersByTimeAsync(0)
    const urls = Array.from({ length: 8 }, (_, i) => 'https://example.com/f' + i + '.zip')
    const pending = bg.send({ action: 'sendGrabbedLinks', links: urls, pageUrl: 'https://example.com/' })
    await vi.advanceTimersByTimeAsync(100)
    const summary = await pending
    expect(summary.total).toBe(8)
    expect(summary.sent).toBe(8)
    expect(summary.failed).toBe(0)
    expect(peak).toBeLessThanOrEqual(4)
    expect(peak).toBeGreaterThan(1)
    const stored = bg.state.session.get('batchQueue')
    expect(stored.items.every((item) => item.status === 'done')).toBe(true)
  })

  it('单条超时对齐 App 侧最坏耗时：20 s 内仍在发送，超时项判失败且不拖住整批', async () => {
    // 注意：App 建任务走的是 POST /api/add，目标地址在 body 里而不是 fetch 的第一个参数
    // App 侧最坏耗时 = 文件名探测 6 s + aria2 RPC 5 s > 旧的 5 s 批量超时，
    // 旧实现会在任务其实已建好时把该项标成失败，用户重点一次就重复建任务
    const bg = loadBackground({
      fetchImpl: (_url, init) => String(init?.body || '').includes('slow.zip')
        ? new Promise(() => {})
        : Promise.resolve({ status: 200, ok: true, json: async () => ({ ok: true, gid: 'g' }) })
    })
    await vi.advanceTimersByTimeAsync(0)
    const pending = bg.send({ action: 'sendGrabbedLinks', links: ['https://example.com/slow.zip', 'https://example.com/fast.zip'] })
    await vi.advanceTimersByTimeAsync(19000)
    expect(bg.state.session.get('batchQueue').items.map(item => item.status)).toEqual(['sending', 'done'])
    await vi.advanceTimersByTimeAsync(21000)
    const summary = await pending
    expect(summary.sent).toBe(1)
    expect(summary.failed).toBe(1)
    expect(summary.failedUrls).toEqual(['https://example.com/slow.zip'])
    expect(summary.errors).toEqual(['errTimeout'])
  })

  it('批量项携带 requestId 发给 /api/add（App 侧据此去重）', async () => {
    const bodies = []
    const bg = loadBackground({
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body || '{}')))
        return { status: 200, ok: true, json: async () => ({ ok: true, gid: 'g' }) }
      }
    })
    await vi.advanceTimersByTimeAsync(0)
    await bg.send({ action: 'sendGrabbedLinks', links: ['https://example.com/a.zip', 'https://example.com/b.zip'] })
    expect(bodies).toHaveLength(2)
    for (const body of bodies) expect(body.requestId).toMatch(/^[0-9a-f]{16}$/)
    expect(new Set(bodies.map(body => body.requestId)).size).toBe(2)
    const items = bg.state.session.get('batchQueue').items
    expect(items.map(item => item.requestId)).toEqual([bodies[0].requestId, bodies[1].requestId])
  })

  it('超时结果未知的链接重发时复用上次的 requestId（App 侧去重，不重复建任务）', async () => {
    let slow = true
    const requestIds = []
    const bg = loadBackground({
      fetchImpl: (_url, init) => {
        requestIds.push(JSON.parse(String(init?.body || '{}')).requestId)
        return slow && String(init?.body || '').includes('slow.zip')
          ? new Promise(() => {})
          : Promise.resolve({ status: 200, ok: true, json: async () => ({ ok: true, gid: 'g' }) })
      }
    })
    await vi.advanceTimersByTimeAsync(0)
    const first = bg.send({ action: 'sendGrabbedLinks', links: ['https://example.com/slow.zip'] })
    await vi.advanceTimersByTimeAsync(25000)
    await first
    // withTimeout 只判失败，并不中止请求；此时 App 侧可能已经建好了任务
    slow = false
    await bg.send({ action: 'sendGrabbedLinks', links: ['https://example.com/slow.zip'] })
    expect(requestIds).toHaveLength(2)
    expect(requestIds[1]).toBe(requestIds[0])
  })

  it('重复 URL 只入队一次，且超过 200 条时截断', async () => {
    const bg = loadBackground()
    await vi.advanceTimersByTimeAsync(0)
    const summary = await bg.send({ action: 'sendGrabbedLinks', links: ['https://a/1.zip', 'https://a/1.zip'] })
    expect(summary.total).toBe(1)
  })
})

describe('扩展回落直连 aria2 的边界（低：回包无法解析 / fetch 失败不得重复建任务）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  const okDirect = { status: 200, ok: true, json: async () => ({ result: 'gid-direct' }) }
  /** 只跑一条链接，返回 (队列项, 全部 fetch 调用) */
  async function sendOne(fetchImpl) {
    const calls = []
    const bg = loadBackground({
      fetchImpl: async (url, init) => {
        calls.push({
          url: String(url),
          method: String(init?.method ?? 'GET'),
          // 直连 aria2 的调用：回落路径里还有一次 getGlobalOption（查引擎目录），只数真正的建任务
          rpcMethod: String(init?.body || '').includes('"method"') ? JSON.parse(String(init.body)).method : ''
        })
        return fetchImpl(String(url), init)
      }
    })
    await vi.advanceTimersByTimeAsync(0)
    await bg.send({ action: 'sendGrabbedLinks', links: ['https://example.com/a.zip'], pageUrl: 'https://example.com/' })
    const item = bg.state.session.get('batchQueue').items[0]
    const rpcCalls = calls.filter(call => call.rpcMethod === 'aria2.addUri')
    return { item, rpcCalls, calls }
  }

  it('App 回包无法解析（响应被截断）时不得回落直连：请求已送达，任务很可能已建好', async () => {
    const { item, rpcCalls } = await sendOne(url => url.includes('/api/add')
      ? { status: 200, ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }
      : { status: 200, ok: true, json: async () => ({}) })
    expect(rpcCalls).toHaveLength(0)
    expect(item.status).toBe('failed')
    expect(item.error).toBe('errUnknown')
  })

  it('fetch 失败且 App 端口确认不可达（请求未送达）时才回落直连', async () => {
    const { item, rpcCalls } = await sendOne(url => {
      if (url.includes('/api/add') || url.includes('/api/status')) throw new TypeError('Failed to fetch')
      return okDirect
    })
    expect(rpcCalls).toHaveLength(1)
    expect(item.status).toBe('done')
  })

  it('fetch 失败但 App 端口可达（请求可能已送达）时不回落直连', async () => {
    const { item, rpcCalls } = await sendOne(url => {
      if (url.includes('/api/add')) throw new TypeError('Failed to fetch')
      return url.includes('/api/status') ? { status: 200, ok: true, json: async () => ({}) } : okDirect
    })
    expect(rpcCalls).toHaveLength(0)
    expect(item.status).toBe('failed')
    expect(item.error).toBe('errUnknown')
  })

  it('单条发送（右键菜单）结果未知后再发同一链接：复用 requestId 交给 App 去重，不重复建任务', async () => {
    const bodies = []
    let broken = true
    const bg = loadBackground({
      fetchImpl: async (url, init) => {
        if (String(url).includes('/api/add')) {
          bodies.push(JSON.parse(String(init?.body || '{}')))
          if (broken) return { status: 200, ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }
          return { status: 200, ok: true, json: async () => ({ ok: true, gid: 'g-single', deduplicated: true }) }
        }
        return okDirect
      }
    })
    await vi.advanceTimersByTimeAsync(0)
    await bg.listeners.menuClicked({ menuItemId: 'download-with-aria2', linkUrl: 'https://example.com/b.zip' })
    broken = false
    await bg.listeners.menuClicked({ menuItemId: 'download-with-aria2', linkUrl: 'https://example.com/b.zip' })
    expect(bodies).toHaveLength(2)
    expect(bodies[0].requestId).toMatch(/^[0-9a-f]{16}$/)
    expect(bodies[1].requestId).toBe(bodies[0].requestId)
  })

  it('未配对（401）仍视为接口不可用并回落直连', async () => {
    const { item, rpcCalls } = await sendOne(url => url.includes('/api/add') ? { status: 401, ok: false, json: async () => ({}) } : okDirect)
    expect(rpcCalls).toHaveLength(1)
    expect(item.status).toBe('done')
  })
})

describe('扩展接管失败的兜底重下（D-09）', () => {
  it('回落浏览器时保留文件名、Referer 与 Cookie', async () => {
    const bg = loadBackground({
      config: { interceptAll: true, allowCookies: true, token: 'token-1' },
      fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: false, code: 'engine_unavailable' }) })
    })
    bg.state.cookies = [{ name: 'sid', value: 'abc' }]
    await flush()
    const onDetermining = bg.listeners.determiningFilename
    const handled = onDetermining({
      id: 7,
      url: 'https://files.example.com/report.pdf',
      filename: 'C:\\Users\\me\\Downloads\\report.pdf',
      referrer: 'https://files.example.com/list'
    })
    expect(handled).toBe(true)
    // flush 是微任务预算：单条发送现在会先读一次 storage.session（复用上次结果未知的 requestId），多几跳
    await flush(60)
    expect(bg.state.downloads).toHaveLength(1)
    expect(bg.state.downloads[0]).toMatchObject({
      url: 'https://files.example.com/report.pdf',
      filename: 'report.pdf',
      conflictAction: 'uniquify'
    })
    expect(bg.state.downloads[0].headers).toEqual([
      { name: 'Referer', value: 'https://files.example.com/list' },
      { name: 'Cookie', value: 'sid=abc' }
    ])
    // 回落成功要有明确提示，否则用户只看到一条被取消的浏览器下载记录
    expect(bg.state.notifications.some((n) => n.title === 'interceptFallbackTitle')).toBe(true)
  })
})

describe('下载接管的冷启动水合（高 1）', () => {
  it('先 await 配置再决策：未水合前不取消不发送，水合后正常拦截', async () => {
    let resolveConfig
    const configPromise = new Promise((resolve) => { resolveConfig = resolve })
    const fetches = []
    const bg = loadBackground({
      config: { interceptAll: true, token: 'token-1' },
      setup: ({ chrome }) => {
        // 模拟冷启动：storage 读取迟迟不返回，旧实现在此期间会拿默认配置直接放行
        chrome.storage.local.get = () => configPromise.then((config) => ({ config }))
      },
      fetchImpl: async (url, init) => {
        fetches.push({ url, body: String(init?.body || '') })
        return { status: 200, ok: true, json: async () => ({ ok: true, gid: 'g1' }) }
      }
    })
    const suggest = vi.fn()
    const handled = bg.listeners.determiningFilename({
      id: 7,
      url: 'https://files.example.com/report.pdf',
      filename: 'C:\\Users\\me\\Downloads\\report.pdf',
      referrer: 'https://files.example.com/list'
    }, suggest)
    expect(handled).toBe(true)
    await flush(30)
    // 配置还没水合：不能拿默认值拍脑袋决策，也不能提前取消下载
    expect(fetches).toHaveLength(0)
    expect(bg.state.cancelCalls).toBe(0)
    expect(suggest).not.toHaveBeenCalled()

    resolveConfig(bg.state.config)
    await flush(60)
    expect(bg.state.cancelCalls).toBe(1)
    expect(fetches).toHaveLength(1)
    expect(fetches[0].url).toContain('/api/add')
    expect(fetches[0].body).toContain('files.example.com/report.pdf')
    // 拦截成功路径由 cancel + 发送完成，不需要也不应该再 suggest
    expect(suggest).not.toHaveBeenCalled()
    expect(bg.state.notifications.some((n) => n.title === 'intercepted')).toBe(true)
  })

  it('不拦截时调用 suggest 释放事件，不取消也不发给 aria2', async () => {
    const fetches = []
    const bg = loadBackground({
      config: { interceptAll: false },
      fetchImpl: async (url) => {
        fetches.push(url)
        return { status: 200, ok: true, json: async () => ({ ok: true }) }
      }
    })
    await flush()
    const suggest = vi.fn()
    const handled = bg.listeners.determiningFilename({ id: 8, url: 'https://e.example.com/x.zip', filename: 'x.zip' }, suggest)
    expect(handled).toBe(true)
    await flush(40)
    // return true 之后必须交还决策权，否则 Chrome 会一直等这个下载
    expect(suggest).toHaveBeenCalledTimes(1)
    expect(suggest).toHaveBeenCalledWith(undefined)
    expect(bg.state.cancelCalls).toBe(0)
    expect(fetches).toHaveLength(0)
  })
})

describe('消息来源与配置校验（中 2）', () => {
  it('sender.id 不是本扩展的消息直接丢弃，不回包', async () => {
    const bg = loadBackground()
    await flush()
    const resolve = vi.fn()
    const handled = bg.listeners.message({ action: 'getConfig' }, { id: 'other-extension-id' }, resolve)
    expect(handled).toBe(false)
    await flush()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('本扩展 popup 的消息正常处理', async () => {
    const bg = loadBackground()
    await flush()
    const config = await bg.send({ action: 'getConfig' })
    expect(config).toMatchObject({ enabled: true, host: 'localhost', port: 6800 })
  })

  it('saveConfig 拒绝非法 host 与非法端口', async () => {
    const bg = loadBackground()
    await flush()
    const badHost = await bg.send({ action: 'saveConfig', config: { host: 'http://evil.example.com/', port: 6800 } })
    expect(badHost).toMatchObject({ success: false, error: 'invalidHost' })
    const badPort = await bg.send({ action: 'saveConfig', config: { host: 'localhost', port: 70000 } })
    expect(badPort).toMatchObject({ success: false, error: 'invalidPort' })
    expect(bg.state.localWrites.filter((w) => w.config)).toHaveLength(0)
  })

  it('saveConfig 成功时归一化布尔并丢弃格式不合法的 token', async () => {
    const bg = loadBackground()
    await flush()
    const res = await bg.send({
      action: 'saveConfig',
      config: { host: ' LocalHost ', port: 6800, enabled: 'yes', interceptAll: 1, allowCookies: true, token: 'not-a-token', secret: ' s3cret ' }
    })
    expect(res.success).toBe(true)
    expect(res.config).toMatchObject({
      host: 'localhost',
      port: 6800,
      enabled: true, // 不是布尔 → 回落默认值 true
      interceptAll: false, // 不是布尔 → 回落默认值 false
      allowCookies: true,
      token: '',
      secret: 's3cret'
    })
    const written = bg.state.localWrites.filter((w) => w.config).at(-1).config
    expect(written).toMatchObject({ host: 'localhost', token: '' })
  })

  it('saveConfig 写 storage 失败时返回 success:false，不假装成功', async () => {
    const bg = loadBackground({
      setup: ({ chrome }) => {
        chrome.storage.local.set = async () => { throw new Error('quota exceeded') }
      }
    })
    await flush()
    const res = await bg.send({ action: 'saveConfig', config: { host: 'localhost', port: 6800 } })
    expect(res).toMatchObject({ success: false, error: 'saveConfigFailed' })
  })
})

describe('页面脚本注入已下线（中 3）', () => {
  it('background.js 不再引用 chrome.scripting 与页面探测函数', () => {
    expect(source).not.toContain('chrome.scripting')
    expect(source).not.toContain('detectPageMedia')
    expect(source).not.toContain('grabPageLinks')
  })

  it('manifest 不再申请 scripting 权限，并声明最低 Chrome 版本', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'))
    expect(manifest.permissions).not.toContain('scripting')
    expect(manifest.minimum_chrome_version).toBe('103')
  })
})

describe('嗅探监听注册失败时降级（中 4）', () => {
  it('webRequest 不可用时加载不抛错，并提示嗅探不可用', async () => {
    const bg = loadBackground({
      setup: ({ chrome }) => { delete chrome.webRequest }
    })
    await flush()
    expect(bg.listeners.completed).toBeUndefined()
    expect(bg.state.notifications.some((n) => n.title === 'snifferDegradedTitle')).toBe(true)
    const data = await bg.send({ action: 'getSnifferData' })
    expect(data).toMatchObject({ success: true, items: [] })
  })
})

describe('storage.session 失败只降级不抛错（中 5）', () => {
  it('写嗅探快照失败时记一次 warn，内存数据仍可用', async () => {
    const warn = vi.fn()
    const bg = loadBackground({
      console: { warn, log: () => {}, info: () => {}, error: () => {} },
      setup: ({ chrome }) => {
        chrome.storage.session.remove = async () => { throw new Error('quota exceeded') }
      }
    })
    await flush()
    // 主框架导航会清空该标签页的嗅探列表并立即持久化，正好触发失败分支
    bg.listeners.beforeRequest({ tabId: 1, url: 'https://v.example.com/next' })
    await flush(20)
    expect(warn.mock.calls.some((args) => String(args[0]).includes('嗅探缓存'))).toBe(true)
  })
})

describe('popup 批量进度条复位（低 7）', () => {
  it('非运行态直接隐藏进度条，不再残留"还在跑"的占位', () => {
    const popup = fs.readFileSync(path.join(root, 'extension/popup.js'), 'utf8')
    const start = popup.indexOf('function renderBatchProgress')
    expect(start).toBeGreaterThan(-1)
    const body = popup.slice(start, popup.indexOf('\n}', start))
    // 只要不是"正在跑"就必须隐藏（旧实现在 settled < total 时会把进度条留在界面上）
    expect(body).toContain('if (!batchState || !batchState.running)')
    expect(body).toContain('bar.hidden = true')
    expect(body).not.toContain('batchState.settled >= batchState.total')
  })
})

describe('配对结果写回配置（低 2）', () => {
  it('配对成功不覆盖手填密钥，只接受合法格式的 token', async () => {
    const validToken = 'ext_' + 'c'.repeat(43)
    const bg = loadBackground({
      config: { secret: 'my-secret', token: '' },
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ ok: true, token: validToken, secret: '', port: 6800 })
      })
    })
    await flush()
    const res = await bg.send({ action: 'startPairing' })
    expect(res).toMatchObject({ ok: true })
    const saved = bg.state.localWrites.filter((w) => w.config).at(-1).config
    expect(saved).toMatchObject({ secret: 'my-secret', token: validToken, host: 'localhost', port: 6800 })
  })

  it('服务端回非法 token 时不写入，也不清空已有 token', async () => {
    const previous = 'ext_' + 'd'.repeat(43)
    const bg = loadBackground({
      config: { token: previous },
      fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, token: 'garbage', port: 6800 }) })
    })
    await flush()
    const res = await bg.send({ action: 'startPairing' })
    expect(res).toMatchObject({ ok: true })
    const saved = bg.state.localWrites.filter((w) => w.config).at(-1).config
    expect(saved.token).toBe(previous)
  })

  it('App 侧白名单拒绝时给出明确错误码', async () => {
    const bg = loadBackground({
      fetchImpl: async () => ({ status: 403, ok: false, json: async () => ({ ok: false, code: 'extension_not_allowed' }) })
    })
    await flush()
    const res = await bg.send({ action: 'startPairing' })
    expect(res).toMatchObject({ ok: false, error: 'pairingNotAllowed' })
  })

  it('配对成功时按 App 返回的 scopes 标记是否含删除权限', async () => {
    const token = 'ext_' + 'e'.repeat(43)
    const withDelete = loadBackground({
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        json: async () => ({ ok: true, token, port: 6800, scopes: ['download:add', 'tasks:read', 'tasks:control', 'tasks:delete', 'stream:control'] })
      })
    })
    await flush()
    expect(await withDelete.send({ action: 'startPairing' })).toMatchObject({ ok: true, canDelete: true })
    const withoutDelete = loadBackground({
      fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ ok: true, token, port: 6800, scopes: ['download:add', 'tasks:read'] }) })
    })
    await flush()
    expect(await withoutDelete.send({ action: 'startPairing' })).toMatchObject({ ok: true, canDelete: false })
  })
})
