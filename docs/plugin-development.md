# 插件开发指南

Aria2Desktop 插件运行在独立的 Electron `utilityProcess` 中。插件崩溃或死循环只会
结束自己的进程，不会冻结下载器主进程；插件与主进程之间只能通过白名单 API 通信。

> 安全模型：`vm` 仍然用于限制插件能直接访问的全局对象，但它不是安全边界。
> 请把插件视为“与本机用户等权的代码”，只安装可信来源，并在启用前检查权限。

加载链上还有几道**纵深防御**（只降低误用与投毒成本，不改变上面的信任模型）：

- 插件 worker 只继承显式白名单环境变量（`PATH`/`TEMP`/`APPDATA` 等），不继承父进程
  的完整环境——代理凭据、CI token、`NODE_OPTIONS` 都不会传给插件；
- 进程内 `vm` 不注入宿主内建对象（`Object`/`Function` 由 vm 上下文自带），桥接函数
  去原型并冻结，并关闭 `eval`/`new Function`/`WebAssembly`（`codeGeneration`）；
- 生产构建缺少 `pluginHost.js` 时插件直接进入 `error`，不会静默退回主进程执行；
- 本地插件目录在加载时复验 `.market.json`（见「本地插件来源校验」一节）。

## 内置示例：Auto Retry

安装包自带 `plugins/auto-retry`。它实现的是**原生界面没有提供**的能力：下载失败后
自动重试。应用本身只有手动的「重试」按钮；该插件监听 `onDownloadError`，读取失败任务
的原始 URI 并重新加入队列，最多重试 3 次，每次重试前通过系统通知告知用户。

它只重试**可恢复**的 aria2 错误码（超时、网络、域名解析、HTTP 头异常等），磁盘满、
文件已存在、校验失败这类重试也不会成功的错误直接放弃；重试次数按 gid 记录，并把计数
转移到 `addUri` 返回的新 gid 上（aria2 每次重试都会生成新 gid）。

```js
// plugins/auto-retry/index.js（节选）
onDownloadError(task) {
  return aria2.getStoppedTasks().then((stopped) => {
    const current = stopped.find(item => item.gid === task.gid)
    const uris = current.files.flatMap(file => file.uris.map(item => item.uri))
    return aria2.addUri(uris, { dir: current.dir })
  })
}
```

内置插件首次启动时默认停用，用户需要在设置 → 插件页确认权限后手动启用。

## 目录结构

```
<userData>/plugins/<plugin-id>/
├── manifest.json      # 必需
└── index.js           # 默认入口，可由 manifest.main 指定
```

Windows 上 `<userData>` 默认为 `%APPDATA%\aria2-desktop`；macOS 为
`~/Library/Application Support/aria2-desktop`；Linux 为 `~/.config/aria2-desktop`。
设置 → 插件页可直接打开插件目录。

## manifest.json

```json
{
  "id": "com.example.hello",
  "name": "Hello Aria2",
  "version": "1.0.0",
  "description": "示例插件",
  "author": "Example",
  "main": "index.js",
  "permissions": ["aria2:read", "notify"]
}
```

| 字段 | 说明 |
|---|---|
| `id` | 唯一标识，建议反向域名；市场安装要求 `^[a-zA-Z0-9][a-zA-Z0-9._-]{1,80}$` |
| `name` / `version` | 显示名称与语义化版本，必填 |
| `main` | 入口文件名，默认 `index.js`；禁止路径穿越 |
| `permissions` | 见下表，缺省视为无权限 |

## 权限

| 权限 | 允许的 API |
|---|---|
| `aria2:read` | `aria2.getGlobalStat/getActiveTasks/getWaitingTasks/getStoppedTasks` |
| `aria2:write` | `aria2.addUri/pause/unpause/remove` |
| `settings:read` | `settings.get(key)`；返回前已剔除所有密钥字段 |
| `notify` | `notify.send(title, body)` |

## 插件入口

入口文件在加载时同步执行一次，必须导出生命周期函数：

```js
module.exports = {
  async onActivate() {
    console.log('plugin activated')
  },
  async onDeactivate() {
    // 清理定时器、连接等资源
  },
  async onDownloadStart(task) {
    // task = { gid, name }
  },
  async onDownloadComplete(task) {
    const stat = await aria2.getGlobalStat()
    notify.send('下载完成', `${task.name} · 当前速度 ${stat.downloadSpeed}`)
  },
  async onDownloadError(task) {
    // task = { gid, name }，可用于失败告警或自动重试
  }
}
```

可用的全局对象：标准 JS 内建、`console`（log/warn/error）、`setTimeout`、`setInterval`、
`aria2`、`settings`、`notify`。不支持 `require`、`process`、文件系统或任意网络请求——
需要新能力时应在主进程扩展白名单 API，而不是让插件直接触达系统。

## 本地调试

1. 把插件目录放到插件目录下；
2. 在设置 → 插件页启用（首次启用会显示权限确认）；
3. 日志写入应用日志文件，设置页可直接打开日志目录；
4. 修改代码后禁用再启用插件即可重新加载；多次崩溃会自动重启（最多 3 次），
   超过后状态显示为 `error`，设置页会展示最后一次错误。

## 发布到插件市场

市场注册表是一个 HTTPS JSON 文件，支持顶层数组或 `{ "plugins": [...] }`：

```json
{
  "plugins": [
    {
      "id": "com.example.hello",
      "name": "Hello Aria2",
      "version": "1.0.0",
      "description": "示例插件",
      "author": "Example",
      "homepage": "https://example.com/hello",
      "entryUrl": "https://example.com/hello/index.js",
      "sha256": "<入口文件的 64 位 SHA-256>",
      "signature": "<Base64(Ed25519 签名)>",
      "publisher": "<PEM 公钥或可信发布者标识>",
      "permissions": ["aria2:read", "notify"],
      "main": "index.js"
    }
  ]
}
```

- `entryUrl` 必须是 HTTPS，入口文件大小上限 2 MB；
- `sha256` 必填，安装时强制比对；
- 签名**默认强制**：安装时用设置 → 插件页「可信发布者」里的公钥验签，**留空则回落到
  内置官方公钥**（因此“忘了配置”不会退化成“跳过验签”）；未签名或验签失败一律拒绝安装。
  **只接受 Ed25519**（密钥类型不是 Ed25519 直接判失败，不会回退到 RSA/ECDSA）：
  `crypto.sign(null, data, privateKey)`，公钥为 PEM 或 SPKI Base64。
- 安装后的元数据保存在插件目录的 `.market.json`，包含 `id`/`publisher`/`signature`/`sha256`/`installedAt`，
  便于审计与后续升级比对；**每次加载都会复验**（见「本地插件来源校验」）。
- 升级时若新版本申请的权限比旧版本多，安装会**强制停用**该插件并在结果里返回
  `PERMISSIONS_EXPANDED:<权限列表>`，等用户重新确认权限后再手动启用。

### 注册表签名

注册表本身也要签：非空清单必须带顶层 `signature` 字段，客户端用内置官方公钥（或你在
“可信发布者”里配置的公钥）验签，验不过直接拒绝加载，报 `REGISTRY_SIGNATURE_INVALID`。
**空清单（`plugins: []`）是唯一免签例外**——没有条目就没有可安装的代码。

签名口径：删掉 `signature` 字段后做稳定序列化（对象键排序、丢弃 `undefined`、数组保序），
用 Ed25519 私钥 `crypto.sign(null, payload, privateKey)`，结果 Base64 写回 `signature`。
仓库自带工具（见 `scripts/plugin-registry/README.md`）：

```bash
node scripts/plugin-registry/sign-registry.mjs sign plugin-registry.json \
  --key private-key.pem --out plugin-registry.signed.json
node scripts/plugin-registry/sign-registry.mjs verify plugin-registry.json --pubkey public-key.pem
npm run verify:registry            # 发布前闸门：结构 + 签名口径 + 固定 tag 与版本对齐
npm run verify:registry -- --online  # 额外比对已发布注册表与本仓库文件一致
```

## 本地插件来源校验

市场安装会在插件目录写入 `.market.json`；加载任何本地插件目录时都会复验它：

1. 入口文件（`manifest.main`，默认 `index.js`）的 SHA-256 必须与 `.market.json` 记录一致
   ——挡住“装完再改本地文件”；
2. `.market.json` 的 `id` 必须与 `manifest.json` 的 `id` 一致；
3. 有签名时用可信发布者公钥验 Ed25519（未配置则用内置官方公钥）；没有签名一律拒绝；
4. 任一项失败：插件**默认禁用**并写入停用列表，日志里给出原因（`MISSING_MARKET_METADATA`、
   `CHECKSUM_MISMATCH`、`SIGNATURE_INVALID` 等），不会执行插件代码。

明确的豁免/旁路（代码见 `PluginManager.verifyLocalPluginTrust`）：

- **内置插件**：由 `seedBuiltinPlugins` 从应用资源复制，id 记录在 `seededBuiltinPlugins`，
  完整性由安装包签名负责，不要求 `.market.json`；
- **未打包开发环境**（`app.isPackaged !== true`）：本地调试插件通常没有市场元数据，跳过校验；
- **开发者模式**（设置 → 插件页）：跳过签名校验，但**仍然校验 SHA-256**，安装结果会返回
  `UNSIGNED_DEVELOPER_MODE`/`SIGNATURE_INVALID_DEVELOPER_MODE` 警告。

也就是说，手工把插件目录拷进 `<userData>/plugins` 后：正式安装版默认会被禁用，除非该目录
来自市场安装（有 `.market.json`）或处于上述豁免场景。开发者模式是给本地调试用的旁路，
不建议在长期使用的正式环境中开启。

## 权限与信任建议

- 只声明真正需要的权限；`settings:read` 虽然已脱敏，仍可能暴露目录结构等信息；
- 不要在插件里硬编码令牌或密码；
- 市场安装强制 SHA-256 校验；签名默认强制（未配置可信发布者时回落到内置官方公钥），
  二者都通过才会解压写入，开发者模式是唯一例外；
- 本地插件加载时会复验 `.market.json` 的哈希与签名，缺失或失败默认禁用（见上文豁免说明）。
