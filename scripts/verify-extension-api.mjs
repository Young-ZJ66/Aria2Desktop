#!/usr/bin/env node
/**
 * 本地接口的端到端验证脚手架（`npm run verify:extension-api`）
 *
 * 为什么长这样（本环境/CI 都跑不了 Electron GUI，所以不能靠启动应用来验）：
 * 1) 桩掉 `require('electron')`（logger 等模块需要）；
 * 2) 用 module cache 替换 settings 访问器（真实实现要 safeStorage 解密，纯 Node 下拿不到密钥），
 *    喂入自制设置：临时下载目录 + 自制 RPC 密钥 + 一份"自定义分类表"（用来证明自定义规则真的生效）；
 * 3) 起一个**真实 aria2 引擎**（仓库自带 resources/aria2/<platform>/<arch>/，务必 --no-conf 以免读到用户配置）；
 * 4) 加载**编译产物** dist/electron/**，打真实 HTTP/RPC 请求逐项断言。
 *
 * 端口说明：服务端用 6809 而不是默认的 6801——**用户本机应用可能正开着并占用 6801**，
 * 那样请求会打到真实应用上、用假密钥全 401，产生一堆"假失败"。
 *
 * 前置：需先 `npm run build:electron`（本脚本验证的是编译产物，不是源码）。
 * 平台：引擎按当前平台/架构取；Windows 版随仓库提供，macOS/Linux 需自备。
 */
import Module from 'node:module'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(root, 'dist/electron/electron')
const AUTH_SECRET = 'harness-secret-abc123'
// 端口可经环境变量覆盖：Windows 的 TIME_WAIT 会让固定端口 bind 失败（SO_REUSEADDR
// 语义与 Unix 不同），本地/CI 遇到端口冲突时换一个即可，不必改脚本。
const HARNESS_PORT = Number(process.env.VERIFY_API_PORT ?? 0) || 6809
const ARIA2_PORT = 6800

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aria2-api-verify-'))
const downloadDir = path.join(work, 'downloads')
fs.mkdirSync(downloadDir, { recursive: true })

/**
 * 引擎二进制路径：与运行时一致，按 `resources/aria2/<platform>/<arch>/` 取，
 * 找不到再回落旧布局（`resources/aria2c.exe`），保证老检出仍可跑。
 */
function resolveAria2Binary() {
  const archDir = process.arch === 'ia32' ? 'ia32' : process.arch === 'arm64' ? 'arm64' : 'x64'
  const binName = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c'
  const scoped = path.join(root, 'resources', 'aria2', process.platform, archDir, binName)
  if (fs.existsSync(scoped)) return scoped
  return path.join(root, 'resources', binName)
}

const results = []
const check = (name, ok, detail = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`)

// ---- 前置检查 ----
if (!fs.existsSync(path.join(DIST, 'services/extensionApiServer.js'))) {
  console.error('未找到编译产物，请先运行: npm run build:electron')
  process.exit(2)
}
const aria2Exe = resolveAria2Binary()
if (!fs.existsSync(aria2Exe)) {
  console.error(`未找到 aria2: ${aria2Exe}（本脚本目前依赖 Windows 版 aria2）`)
  process.exit(2)
}

// ---- 1) 桩掉 electron ----
// dialog 桩：D-06 起配对确认框由 ExtensionApiServer 自己弹（未注入 confirmPairingWithInfo 时），
// 这里断言"弹窗被触发且携带了请求侧信息"，再按 pairDecision 决定允许/拒绝。
let pairDialogInfo = null
let pairDecision = true // 模拟用户在应用弹窗中点"允许 / 拒绝"
let pairChoice = 0 // 点「允许」时选的是哪个按钮：0 = 允许（不含删除），1 = 允许并可删除任务
const fakeElectron = {
  app: { isPackaged: false, getVersion: () => '1.0.8', getPath: () => work },
  dialog: {
    showMessageBox: async (options) => {
      pairDialogInfo = options
      return { response: pairDecision ? pairChoice : 2 }
    }
  }
}
const originalLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return fakeElectron
  return originalLoad.call(this, request, ...rest)
}

// ---- 2) 替换 settings 访问器 ----
const harnessSettings = {
  aria2: { port: ARIA2_PORT, secret: AUTH_SECRET, downloadDir },
  download: { defaultDir: downloadDir, maxConnectionPerServer: 4, minSplitSize: '1M', autoStart: true },
  category: {
    autoClassify: true,
    categories: [
      { id: 'general', dir: '', extensions: [] },
      { id: 'video', dir: 'Video', extensions: ['mp4', 'mkv'] },
      { id: 'music', dir: 'Music', extensions: ['mp3'] },
      { id: 'images', dir: 'Images', extensions: ['jpg', 'png'] },
      { id: 'documents', dir: 'Documents', extensions: ['pdf', 'txt'] },
      { id: 'compressed', dir: 'Compressed', extensions: ['zip', 'rar', '7z'] },
      // 与内置默认不同：用于证明"你在 App 里自定义的目录名确实生效"
      { id: 'programs', dir: 'MySetup', extensions: ['exe', 'msi'] }
    ]
  }
}
const accessorPath = require.resolve(path.join(DIST, 'utils/settingsAccessor.js'))
require.cache[accessorPath] = {
  id: accessorPath,
  filename: accessorPath,
  loaded: true,
  exports: {
    getSettingsFresh: () => harnessSettings,
    getSettings: () => harnessSettings,
    saveSettings: () => {},
    bindSettingsStore: () => {}
  }
}

// ---- 3) 起真实 aria2 ----
// 启动参数分两组：基础参数 + 可选日志参数。
// 为什么把 --log 独立出来：某些环境下 aria2 打不开临时目录里的日志文件
// （已实测：`[Logger.cc:73] errorCode=1 Failed to open the file ...`），会**立即以 code 1 退出**，
// 于是整轮验证级联出一堆"引擎不可达"的误报。日志只是诊断便利，不该让验证失败。
const ARIA2_BASE_ARGS = [
  '--no-conf=true',
  '--enable-rpc=true',
  '--rpc-listen-all=false',
  `--rpc-listen-port=${ARIA2_PORT}`,
  `--rpc-secret=${AUTH_SECRET}`,
  `--dir=${downloadDir}`,
  '--continue=true',
  '--auto-file-renaming=true',
  '--quiet=true'
]

let aria2ErrorLog = ''
function startAria2(withLogFile) {
  const args = [...ARIA2_BASE_ARGS]
  if (withLogFile) args.push(`--log=${path.join(work, 'aria2.log')}`)
  const proc = spawn(aria2Exe, args, { stdio: 'ignore' })
  let exited = null
  proc.on('exit', (code, signal) => { exited = `code=${code} signal=${signal}` })
  proc.on('error', (error) => { exited = `spawn error: ${error.message}` })
  return { proc, lastExit: () => exited }
}

let aria2 = startAria2(true)

const API = `http://127.0.0.1:${HARNESS_PORT}`
const request = async (url, init) => {
  try {
    const response = await fetch(url, init)
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
    return { status: response.status, json, text }
  } catch (error) {
    // 网络层异常也让整轮跑完，便于一次看清所有失败项
    return { status: 0, json: null, text: `NETWORK ERROR: ${error.message}` }
  }
}
/**
 * 裸 socket 发原始请求：用于构造 fetch 无法表达的**畸形请求目标**
 * （fetch/undici 会先把 URL 规范化，`//`、`http://[` 这类目标发不出去）。
 */
const rawRequest = (payload) => new Promise((resolve) => {
  const socket = net.connect(HARNESS_PORT, '127.0.0.1', () => socket.write(payload))
  let buf = ''
  socket.on('data', (chunk) => { buf += chunk.toString() })
  socket.on('close', () => resolve(buf || 'NO RESPONSE'))
  socket.on('error', (error) => resolve(`SOCKET ERROR: ${error.message}`))
  socket.setTimeout(3000, () => { socket.destroy(); resolve(buf || 'TIMEOUT') })
})

const rpc = async (method, params = []) => {
  const response = await fetch(`http://127.0.0.1:${ARIA2_PORT}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'verify', method, params: [`token:${AUTH_SECRET}`, ...params] })
  })
  const data = await response.json()
  if (data.error) throw new Error(data.error.message)
  return data.result
}
const withAuth = (extra = {}) => ({ Authorization: `Bearer ${AUTH_SECRET}`, ...extra })
const jsonHeaders = { 'Content-Type': 'application/json' }

const run = async () => {
  /** 等引擎 RPC 就绪；返回是否成功（不再无条件 PASS——那会让"引擎没起来"伪装成 11 个业务失败） */
  const waitForEngine = async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      try { await rpc('aria2.getVersion'); return true } catch { await new Promise((r) => setTimeout(r, 300)) }
    }
    return false
  }

  let engineUp = await waitForEngine()
  if (!engineUp) {
    // 带 --log 启动失败时退回不带日志再试一次（见 ARIA2_BASE_ARGS 上方的说明）
    aria2ErrorLog = `首次启动退出信息: ${aria2.lastExit() ?? '（未退出，但 RPC 无响应）'}`
    try { aria2.proc.kill() } catch { /* 已退出 */ }
    aria2 = startAria2(false)
    engineUp = await waitForEngine()
  }
  check('aria2 引擎已启动', engineUp, engineUp ? '' : aria2ErrorLog)
  if (!engineUp) {
    // 引擎不可用时后续每一项都会失败，徒增噪音：直接以明确原因终止
    throw new Error(`aria2 引擎未能就绪（${ARIA2_PORT} 端口无 RPC 响应）。${aria2ErrorLog}`)
  }

  const { ExtensionApiServer } = require(path.join(DIST, 'services/extensionApiServer.js'))
  const server = new ExtensionApiServer({
    getAppVersion: () => '1.0.8',
    getEngineProcessInfo: () => ({ isRunning: true, pid: aria2.proc.pid }),
    // 故意不注入 confirmPairingWithInfo：验证服务自己用 electron dialog 弹确认框（D-06 默认路径）
    confirmPairing: async () => {
      check('配对: 应用弹出确认框询问用户', true)
      return pairDecision
    }
  })
  server.start(HARNESS_PORT)
  await new Promise((r) => setTimeout(r, 400))

  // ---- A. 鉴权 ----
  const extOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
  check('无密钥 → 401', (await request(`${API}/api/status`)).status === 401)
  check('错误密钥 → 401', (await request(`${API}/api/status`, { headers: { Authorization: 'Bearer wrong' } })).status === 401)
  check('网页来源 → 401（即便密钥正确）',
    (await request(`${API}/api/status`, { headers: withAuth({ Origin: 'https://evil.example.com' }) })).status === 401)
  check('扩展来源 + 正确密钥 → 200', (await request(`${API}/api/status`, { headers: withAuth({ Origin: extOrigin }) })).status === 200)

  const status = await request(`${API}/api/status`, { headers: withAuth() })
  check('status 返回真实引擎版本', typeof status.json?.engine?.version === 'string' && status.json.engine.version.startsWith('1.37'),
    `version=${status.json?.engine?.version}`)
  check('status 返回应用版本', status.json?.appVersion === '1.0.8')

  // ---- B. 路由与方法 ----
  check('未知路径 → 404', (await request(`${API}/api/nope`, { headers: withAuth() })).status === 404)
  check('GET /api/add → 405', (await request(`${API}/api/add`, { headers: withAuth() })).status === 405)
  check('非法协议 file:// → 400', (await request(`${API}/api/add`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: 'file:///C:/Windows/System32/calc.exe' })
  })).status === 400)
  check('超大请求体 → 400（且能正常收到响应，不是 socket 错误）', (await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ url: 'https://a.example.com/x.rar', pad: 'a'.repeat(20 * 1024) })
  })).status === 400)

  // ---- C. 解析（URL 自带后缀，不需要联网） ----
  const rar = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: 'https://example.com/files/test.rar' })
  })
  check('resolve: .rar → Compressed 子目录', rar.json?.resolved?.subdir === 'Compressed', `dir=${rar.json?.resolved?.dir}`)
  check('resolve: 目录落在基础目录之下', String(rar.json?.resolved?.dir).replace(/\\/g, '/').endsWith('/downloads/Compressed'))
  const exe = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: 'https://example.com/setup.exe' })
  })
  check('resolve: 自定义规则生效（exe → MySetup 而非内置 Programs）', exe.json?.resolved?.subdir === 'MySetup',
    `subdir=${exe.json?.resolved?.subdir}`)

  // ---- D. 真实文件名探测（真实网络：GitHub Release 带 Content-Disposition） ----
  const zipUrl = 'https://github.com/Young-ZJ66/Aria2Desktop/releases/download/v1.0.7/Aria2Desktop-1.0.7-x64-portable.zip'
  const probed = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: zipUrl })
  })
  check('resolve: 无文件名链接探测出真实文件名',
    typeof probed.json?.resolved?.fileName === 'string' && probed.json.resolved.fileName.endsWith('.zip'),
    `fileName=${probed.json?.resolved?.fileName}`)
  check('resolve: 探测后按真实后缀归类', probed.json?.resolved?.subdir === 'Compressed')

  // ---- E. 建任务（真实 aria2） ----
  const small = 'https://raw.githubusercontent.com/nodejs/node/main/LICENSE'
  const added = await request(`${API}/api/add`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: small })
  })
  check('add: 返回 gid 且任务真的进了引擎', added.status === 200 && typeof added.json?.gid === 'string', `gid=${added.json?.gid}`)
  const options = added.json?.gid ? await rpc('aria2.getOption', [added.json.gid]) : {}
  check('add: 套用设置里的最大连接数', options['max-connection-per-server'] === '4', `实际=${options['max-connection-per-server']}`)
  check('add: 套用设置里的最小分片（1M）', Number(options['min-split-size']) === 1024 * 1024, `实际=${options['min-split-size']}`)
  check('add: dir 指向解析出的目录', String(options.dir).replace(/\\/g, '/').includes('/downloads'))
  const task = added.json?.gid ? await rpc('aria2.tellStatus', [added.json.gid, ['status']]) : null
  check('add: 任务在引擎中可见', Boolean(task?.status), `status=${task?.status}`)

  // ---- E2. 引擎不可用 → 502 + 错误码（扩展据此提示"请先启动引擎"） ----
  const savedPort = harnessSettings.aria2.port
  harnessSettings.aria2.port = 6899
  const down = await request(`${API}/api/add`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: small })
  })
  check('引擎不可用 → 502', down.status === 502, `status=${down.status}`)
  check('引擎不可用 → 带 engine_unavailable 错误码', down.json?.code === 'engine_unavailable', `code=${down.json?.code}`)
  harnessSettings.aria2.port = savedPort

  // ---- E3. magnet：无文件名、无探测，落到基础目录 ----
  const magnet = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' })
  })
  check('magnet: 接受且落到基础目录（不报错、不分类）',
    magnet.status === 200 && magnet.json?.resolved?.category === 'general' &&
    String(magnet.json?.resolved?.dir).replace(/\\/g, '/').endsWith('/downloads'), `dir=${magnet.json?.resolved?.dir}`)

  // ---- E4. 探测的 SSRF 边界：回环地址不探测 ----
  const loopback = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: 'http://127.0.0.1:9999/no-extension-name' })
  })
  check('回环地址：跳过探测（fileName 未被探测填充）',
    loopback.json?.resolved?.fileName === 'no-extension-name', `fileName=${loopback.json?.resolved?.fileName}`)

  // ---- F. 重名与续传 ----
  // 用独立文件名，避免与上面正在下载的 LICENSE 互相干扰
  const readmeUrl = 'https://raw.githubusercontent.com/nodejs/node/main/README.md'
  fs.writeFileSync(path.join(downloadDir, 'README.md'), 'existing content')
  const conflict = await request(`${API}/api/add`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: readmeUrl })
  })
  check('重名: 识别到冲突', conflict.json?.conflict === true)
  check('重名: 给出带序号的新名字', conflict.json?.renamed === 'README (1).md', `renamed=${conflict.json?.renamed}`)
  const conflictOptions = conflict.json?.gid ? await rpc('aria2.getOption', [conflict.json.gid]) : {}
  check('重名: 新任务使用改后的 out', conflictOptions.out === 'README (1).md', `out=${conflictOptions.out}`)

  fs.writeFileSync(path.join(downloadDir, 'resume-test.zip'), 'partial')
  fs.writeFileSync(path.join(downloadDir, 'resume-test.zip.aria2'), 'control')
  const resume = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ url: 'https://example.com/resume-test.zip' })
  })
  check('续传场景: 不改名（保留 .aria2 控制文件的下载）',
    resume.json?.resolved?.conflict === false && resume.json?.resolved?.out === '',
    `conflict=${resume.json?.resolved?.conflict}`)

  // ---- H. 一键配对（唯一免密端点，来源必须从严） ----
  const pairUrl = `${API}/api/pair`
  const pairBody = { method: 'POST', headers: jsonHeaders, body: '{}' }
  check('配对: GET 方法 → 405', (await request(pairUrl)).status === 405)
  check('配对: 无 Origin → 403', (await request(pairUrl, pairBody)).status === 403)
  check('配对: 网页来源 → 403', (await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: 'https://evil.example.com' } })).status === 403)
  const allowed = await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: extOrigin, 'X-Extension-Version': '1.4.0' } })
  let pairedToken = allowed.json?.token
  let pairedScopes = Array.isArray(allowed.json?.scopes) ? allowed.json.scopes : []
  check('配对: 允许 → 返回受限 token（不再下发 RPC 密钥）',
    allowed.status === 200 && allowed.json?.ok === true
      && typeof pairedToken === 'string' && /^ext_[A-Za-z0-9_-]{43}$/.test(pairedToken)
      && allowed.json?.secret === undefined
      && allowed.json?.port === ARIA2_PORT,
    `token=${typeof pairedToken === 'string' ? pairedToken.slice(0, 8) + '…' : String(pairedToken)} port=${allowed.json?.port} secret=${String(allowed.json?.secret)}`)
  check('配对: token 带四项 scope',
    ['download:add', 'tasks:read', 'tasks:control', 'stream:control'].every(scope => pairedScopes.includes(scope)),
    pairedScopes.join(','))
  check('配对: 默认点「允许」时不签发 tasks:delete',
    !pairedScopes.includes('tasks:delete') && (pairDialogInfo?.buttons ?? []).length === 3,
    `buttons=${(pairDialogInfo?.buttons ?? []).join(' | ')}`)
  pairChoice = 1
  const allowedDelete = await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: extOrigin } })
  check('配对: 点「允许并可删除任务」→ token 额外带 tasks:delete',
    allowedDelete.status === 200 && Array.isArray(allowedDelete.json?.scopes) && allowedDelete.json.scopes.includes('tasks:delete'),
    `scopes=${(allowedDelete.json?.scopes ?? []).join(',')}`)
  pairChoice = 0
  // 同一扩展重复配对会替换旧 token（旧 token 立即失效）：后面的检查继续用默认权限的新 token
  const allowedAgain = await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: extOrigin, 'X-Extension-Version': '1.4.0' } })
  pairedToken = allowedAgain.json?.token
  pairedScopes = Array.isArray(allowedAgain.json?.scopes) ? allowedAgain.json.scopes : []
  check('配对: 确认框展示扩展名称/ID/来源',
    pairDialogInfo !== null
      && String(pairDialogInfo.detail || '').includes('abcdefghijklmnopabcdefghijklmnop')
      && String(pairDialogInfo.detail || '').includes(extOrigin),
    String(pairDialogInfo?.detail || '').split('\n')[0])
  pairDecision = false
  const denied = await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: extOrigin } })
  check('配对: 拒绝 → 403 + pairing_denied', denied.status === 403 && denied.json?.code === 'pairing_denied', `code=${denied.json?.code}`)
  pairDecision = true
  const savedSecret = harnessSettings.aria2.secret
  harnessSettings.aria2.secret = ''
  const noSecret = await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: extOrigin } })
  check('配对: 引擎未设密钥 → 409 并提示先设置密钥',
    noSecret.status === 409 && noSecret.json?.ok === false && noSecret.json?.code === 'secret_required')
  harnessSettings.aria2.secret = savedSecret

  // ---- H2. token 契约：受限 token 能读任务、能控制任务，但越权请求必须被 scope 拦住 ----
  // 这一步是 D-06 的核心收益：扩展手里不再有 RPC 密钥，权限边界由服务端 scope 决定。
  const tokenAuth = (extra = {}) => ({ Authorization: `Bearer ${pairedToken}`, ...extra })
  const tasksRes = await request(`${API}/api/tasks`, { headers: tokenAuth() })
  check('token: 可读任务列表（scope=tasks:read）',
    tasksRes.status === 200 && tasksRes.json?.ok === true && Array.isArray(tasksRes.json?.tasks),
    `status=${tasksRes.status} code=${tasksRes.json?.code || ''}`)

  const addWithToken = await request(`${API}/api/add`, {
    method: 'POST', headers: tokenAuth(jsonHeaders),
    body: JSON.stringify({ url: 'https://example.com/token-add.txt' })
  })
  check('token: 可建任务（scope=download:add）',
    addWithToken.status === 200 && addWithToken.json?.ok === true && typeof addWithToken.json?.gid === 'string',
    `status=${addWithToken.status} code=${addWithToken.json?.code || ''}`)

  const taskActionWithToken = await request(`${API}/api/task`, {
    method: 'POST', headers: tokenAuth(jsonHeaders),
    body: JSON.stringify({ action: 'pause', gid: addWithToken.json?.gid || '' })
  })
  check('token: 可控制任务（scope=tasks:control）',
    taskActionWithToken.status === 200 && taskActionWithToken.json?.ok === true,
    `status=${taskActionWithToken.status} code=${taskActionWithToken.json?.code || ''}`)

  const badAction = await request(`${API}/api/task`, {
    method: 'POST', headers: tokenAuth(jsonHeaders),
    body: JSON.stringify({ action: 'explode', gid: 'x' })
  })
  check('token: 非法任务动作 → 400 invalid_action',
    badAction.status === 400 && badAction.json?.code === 'invalid_action', `code=${badAction.json?.code}`)

  // 手工塞一条只有 tasks:read 的 token：证明 scope 真的在服务端生效，而不是"发什么都能用"
  const { createExtensionToken } = require(path.join(DIST, 'utils/extensionApiCore.js'))
  const readOnlyToken = createExtensionToken()
  const tokenFile = path.join(work, 'extension-tokens.json')
  const tokenRecords = JSON.parse(fs.readFileSync(tokenFile, 'utf8'))
  tokenRecords.unshift({
    token: readOnlyToken,
    scopes: ['tasks:read'],
    extensionId: 'abcdefghijklmnopabcdefghijklmnop',
    extensionName: 'read-only probe',
    origin: extOrigin,
    createdAt: Date.now()
  })
  fs.writeFileSync(tokenFile, JSON.stringify(tokenRecords))
  server.apply()
  const deniedAdd = await request(`${API}/api/add`, {
    method: 'POST', headers: { Authorization: `Bearer ${readOnlyToken}`, ...jsonHeaders },
    body: JSON.stringify({ url: 'https://example.com/scope-denied.txt' })
  })
  check('token: scope 不足 → 403 insufficient_scope',
    deniedAdd.status === 403 && deniedAdd.json?.code === 'insufficient_scope',
    `status=${deniedAdd.status} code=${deniedAdd.json?.code}`)
  const stillReads = await request(`${API}/api/tasks`, { headers: { Authorization: `Bearer ${readOnlyToken}` } })
  check('token: 同一 token 仍可读任务', stillReads.status === 200 && stillReads.json?.ok === true)

  // 撤销后立即失效：设置页"撤销"按钮走的就是这个路径
  const { extensionIdFromOrigin } = require(path.join(DIST, 'utils/extensionApiCore.js'))
  const revokedCount = server.revokeExtension(extensionIdFromOrigin(extOrigin))
  check('token: 撤销扩展授权 → 记录被清除', revokedCount >= 1, `revoked=${revokedCount}`)
  const afterRevoke = await request(`${API}/api/tasks`, { headers: tokenAuth() })
  check('token: 撤销后原 token → 401', afterRevoke.status === 401, `status=${afterRevoke.status}`)

  // ---- H3. /api/unpair：扩展自己点「解除配对」时必须能交还凭据 ----
  // 只在扩展侧清本地 token 会让服务端授权永远留在磁盘上，所以这条路径要能被验证。
  const rePair = await request(pairUrl, { ...pairBody, headers: { ...jsonHeaders, Origin: extOrigin, 'X-Extension-Version': '1.4.0' } })
  const rePairToken = rePair.json?.token
  check('解除配对: 重新配对拿到新 token',
    rePair.status === 200 && typeof rePairToken === 'string' && rePairToken !== pairedToken,
    `status=${rePair.status}`)
  const unpairKeyPath = await request(`${API}/api/unpair`, { method: 'POST', headers: withAuth(jsonHeaders), body: '{}' })
  check('解除配对: 密钥调用不撤销他人授权 → not_a_token',
    unpairKeyPath.status === 200 && unpairKeyPath.json?.revoked === false && unpairKeyPath.json?.code === 'not_a_token',
    `code=${unpairKeyPath.json?.code}`)
  const unpairRes = await request(`${API}/api/unpair`, {
    method: 'POST', headers: { Authorization: `Bearer ${rePairToken}`, ...jsonHeaders }, body: '{}'
  })
  check('解除配对: token 调用 → 撤销成功',
    unpairRes.status === 200 && unpairRes.json?.ok === true && unpairRes.json?.revoked === true,
    `revoked=${String(unpairRes.json?.revoked)}`)
  const afterUnpair = await request(`${API}/api/tasks`, { headers: { Authorization: `Bearer ${rePairToken}` } })
  check('解除配对: 撤销后该 token 立即失效 → 401', afterUnpair.status === 401, `status=${afterUnpair.status}`)

  // ---- G. 畸形请求目标：曾让主进程按"未处理的 Promise 拒绝"直接退出（本轮修复） ----
  // `//` 是最普通的 origin-form 目标，浏览器/curl 随手就能发出；
  // 而 new URL('//' | 'http://[', base) 会抛 TypeError，且解析发生在鉴权之前。
  for (const target of ['//', 'http://[', '//[']) {
    const raw = await rawRequest(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
    check(`畸形请求目标 ${target} → 400（不再抛错）`, raw.startsWith('HTTP/1.1 400'), raw.split('\r\n')[0])
  }
  check('畸形请求之后接口仍可用（进程未被异常终止）',
    (await request(`${API}/api/status`, { headers: withAuth() })).status === 200)

  // ---- G2. fileName 注入面：不得逃出下载目录（本轮修复） ----
  // 该值会作为 aria2 的 out 下发，实测未净化时 `../escape.txt` 能写到下载目录之外。
  const traversal = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ url: 'https://example.com/whatever', fileName: '../escape.txt' })
  })
  check('fileName 目录穿越 → 收敛为纯文件名',
    traversal.json?.resolved?.fileName === 'escape.txt', `fileName=${traversal.json?.resolved?.fileName}`)

  const absName = await request(`${API}/api/resolve`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ url: 'https://example.com/whatever', fileName: 'C:\\Users\\x\\Downloads\\video.mp4' })
  })
  check('fileName 绝对路径 → 只保留文件名（扩展拦截下载给的就是这种）',
    absName.json?.resolved?.fileName === 'video.mp4', `fileName=${absName.json?.resolved?.fileName}`)

  const escapeAdd = await request(`${API}/api/add`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ url: small, fileName: '../escape-add.txt' })
  })
  const escapeOptions = escapeAdd.json?.gid ? await rpc('aria2.getOption', [escapeAdd.json.gid]) : {}
  check('add: 下发的 out 已净化为纯文件名', escapeOptions.out === 'escape-add.txt', `out=${escapeOptions.out}`)
  check('add: out 不含任何路径成分（穿越与绝对路径都被消除）',
    !String(escapeOptions.out).includes('..') && !String(escapeOptions.out).includes('/') &&
    !String(escapeOptions.out).includes('\\'))
  check('add: dir 仍在下载目录之下（文件名净化不影响目录解析）',
    String(escapeOptions.dir).replace(/\\/g, '/').includes('/downloads'))

  // ---- H. 流媒体（yt-dlp）任务端点：扩展下载列表靠它看到不进 aria2 队列的任务 ----
  // 这两条路由只依赖 streamDownloadService 的内存快照表，**不依赖 sendStreamEvent**
  // （本脚手架构造 ExtensionApiServer 时没传它），据此也能证明新端点没把通知链路当成必需依赖。
  const streamList = await request(`${API}/api/stream-tasks`, { headers: withAuth() })
  check('stream-tasks: 扩展来源 + 正确密钥 → 200', streamList.status === 200, `status=${streamList.status}`)
  check('stream-tasks: 返回 ok 与任务数组（无下载时为空数组）',
    streamList.json?.ok === true && Array.isArray(streamList.json.tasks), `body=${streamList.text?.slice(0, 80)}`)
  check('stream-tasks: 无密钥 → 401',
    (await request(`${API}/api/stream-tasks`)).status === 401)
  check('stream-tasks: POST 方法 → 405',
    (await request(`${API}/api/stream-tasks`, { method: 'POST', headers: withAuth(jsonHeaders), body: '{}' })).status === 405)

  const streamPause = await request(`${API}/api/stream-task`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ action: 'pause', id: 'sd-not-exist' })
  })
  check('stream-task: 暂停不存在的任务 → 200 + not_running（而不是假装成功）',
    streamPause.status === 200 && streamPause.json?.ok === false && streamPause.json?.code === 'not_running',
    `code=${streamPause.json?.code}`)
  const streamResume = await request(`${API}/api/stream-task`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ action: 'resume', id: 'sd-not-exist' })
  })
  check('stream-task: 继续不存在的任务 → 200 + not_paused',
    streamResume.json?.ok === false && streamResume.json?.code === 'not_paused', `code=${streamResume.json?.code}`)
  const streamRemove = await request(`${API}/api/stream-task`, {
    method: 'POST', headers: withAuth(jsonHeaders),
    body: JSON.stringify({ action: 'remove', id: 'sd-not-exist' })
  })
  check('stream-task: 移除不存在的任务 → 幂等成功（用户要的是这一行消失）',
    streamRemove.json?.ok === true, `body=${streamRemove.text?.slice(0, 80)}`)
  check('stream-task: 缺 id → 400 + invalid_id',
    (await request(`${API}/api/stream-task`, { method: 'POST', headers: withAuth(jsonHeaders), body: '{}' }))
      .json?.code === 'invalid_id')
  check('stream-task: 未知动作 → 400 + invalid_action',
    (await request(`${API}/api/stream-task`, {
      method: 'POST', headers: withAuth(jsonHeaders), body: JSON.stringify({ action: 'explode', id: 'x' })
    })).json?.code === 'invalid_action')
  check('stream-task: GET 方法 → 405',
    (await request(`${API}/api/stream-task`, { headers: withAuth() })).status === 405)
  check('stream-task: 无密钥 → 401',
    (await request(`${API}/api/stream-task`, { method: 'POST', headers: jsonHeaders, body: '{"action":"remove","id":"x"}' })).status === 401)

  // ---- I. 监听开关（D-06）：没有任何可用凭据时不该在 6801 上开着端口 ----
  // 判定逻辑是"设置里有 RPC 密钥 或 有已配对 token"：两者都没有时接口无从鉴权，
  // 此时仍然监听只会白送一个攻击面（任何人能探测到端口存在）。
  check('监听: 有密钥时处于监听状态', server.isListening() === true, `isListening=${server.isListening()}`)
  server.revokeExtension(extensionIdFromOrigin(extOrigin))
  const savedSecretForToggle = harnessSettings.aria2.secret
  harnessSettings.aria2.secret = ''
  server.apply()
  await new Promise((r) => setTimeout(r, 200))
  check('监听: 无密钥且无配对记录 → 停止监听', server.isListening() === false, `isListening=${server.isListening()}`)
  const whileDown = await request(`${API}/api/status`, { headers: withAuth() })
  check('监听: 停止后端口不可用（请求打不进来）', whileDown.status === 0, `status=${whileDown.status}`)

  harnessSettings.aria2.secret = savedSecretForToggle
  server.apply()
  await new Promise((r) => setTimeout(r, 300))
  check('监听: 恢复密钥后重新监听', server.isListening() === true, `isListening=${server.isListening()}`)
  check('监听: 恢复后接口可用', (await request(`${API}/api/status`, { headers: withAuth() })).status === 200)

  // ---- 收尾 ----
  server.stop()
  await new Promise((r) => setTimeout(r, 200))
}

const cleanup = () => {
  try { aria2.proc.kill() } catch { /* 已退出 */ }
  try { fs.rmSync(work, { recursive: true, force: true }) } catch { /* 占用时留给系统清理 */ }
}

run()
  .then(() => {
    for (const line of results) console.log(line)
    const failed = results.filter((line) => line.startsWith('FAIL')).length
    console.log(`\n结果: ${results.length - failed} 项通过，${failed} 项失败`)
    cleanup()
    process.exit(failed ? 1 : 0)
  })
  .catch((error) => {
    for (const line of results) console.log(line)
    console.error('\n脚手架异常:', error)
    cleanup()
    process.exit(2)
  })
