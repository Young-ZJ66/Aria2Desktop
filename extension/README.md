# Aria2 Desktop Browser Extension

Chrome/Edge 扩展：把浏览器里的下载交给 Aria2 Desktop 处理。

## 安装

### 连接应用：一键配对（推荐）

装好扩展后，在弹窗中点「**一键配对 Aria2 Desktop**」→ 应用会弹出确认对话框 → 点「允许（不含删除）」或「允许并可删除任务」，
访问凭据（受限 token）会**自动填入并保存**，无需手动复制粘贴。

> 安全说明：配对需要你在应用弹窗里明确点其中一个「允许」按钮才会签发凭据（直接回车或按 Esc 等于拒绝）；网页无法触发配对
> （仅限本机扩展来源）。确认框会显示扩展名称、扩展 ID、来源与本次**实际授予的权限范围**，
> 请核对后再允许。如果应用弹出了你没有预期的配对请求，请点「拒绝」。

点「允许（不含删除）」签发的 token 只含**最小可用权限**：`download:add`（添加下载）、`tasks:read`（查看任务）、
`tasks:control`（暂停/继续任务）、`stream:control`（流媒体下载），**不能**删除任务。
如果希望扩展也能从队列移除任务，请点「允许并可删除任务」：会额外授予 `tasks:delete`
（移除任务会丢进度，但不删已下载的文件）。已经配对过的扩展需要点「重新配对」才能获得删除权限。
无论哪种 token 都不等于 RPC 密钥——拿不到引擎的完整控制权。

> 可选加固：启动 App 前设置环境变量 `ARIA2_EXTENSION_ALLOWED_IDS=<扩展ID>[,<扩展ID>...]`，
> 可把允许配对的扩展 ID 限制在已知名单内（不设置则不限制，保持开发者加载解压版可用）。
> 开发期扩展 ID 会变时，可再用 `ARIA2_EXTENSION_ALLOW_UNLISTED=1` 显式放行名单外来源。

不想配对也可以手动填：到应用「设置 → RPC 安全设置」点「复制密钥」，粘贴到弹窗的
「访问密钥」输入框保存即可。手动填的是**完整 RPC 密钥**（权限比配对 token 大），
仅在无法配对时使用；配对 token 与密钥不等效。

**解除配对**：点「解除配对」会先变成「确认解除」（两段式，防误触），确认后清除扩展侧保存的密钥并恢复默认连接配置（随时可重新配对）。
解除时会同时请求本机应用**吊销该扩展的访问令牌**：应用在运行则立即失效；应用没运行则提示「已在本机解除，应用侧待下次启动时清理」。
解除后扩展还会主动回收此前为网络嗅探申请的站点访问权限与 cookies 权限（可在浏览器扩展详情页复核）。
如需让**所有**客户端授权一并作废，请到应用「设置 → RPC 安全设置」更换访问密钥——之后所有客户端都需要重新配对。

### 普通用户（Edge 走商店；Chrome 用旁加载）
**Edge**：扩展已上架 **Edge 加载项商店**，直接从商店安装即可（自动更新，无需开发者模式）。
商店地址：<https://microsoftedge.microsoft.com/addons/detail/aria2-desktop/fmjmpbnokancjlangmmepdpdebafkngp>
Chrome 用户，或需要安装商店之外的手动版本，走下面的方式 A / 方式 B。

> ⚠️ **新版 Chrome/Edge 已禁止直接安装非商店 `.crx`**：拖入 `chrome://extensions/` 后会提示
> 「此扩展不是来自任何已知来源，可能是在你不知情的情况下添加的」并**直接禁用扩展，没有「保留」按钮**。
> 这是浏览器策略收紧，不是操作失误。请按下面两种方式之一安装：

**方式 A（最简单）：加载已解压的扩展**
1. 下载 `.zip` 并解压
2. 打开 `chrome://extensions/`（Edge 同）→ 开启右上角「开发者模式」
3. 点「加载已解压的扩展程序」→ 选择解压出的文件夹
- 代价：Windows Chrome 每次启动会提示一次「关闭开发者模式扩展」（可关闭，不影响使用）

**方式 B（一次性配置，无后续提示）：`.crx` + 白名单**
把扩展 ID 加入系统白名单（免管理员，在命令行执行，按使用的浏览器二选一）：
```bat
reg add "HKCU\Software\Policies\Google\Chrome\ExtensionInstallAllowlist" /v 1 /t REG_SZ /d "ndikflbmajhflfndbjblihkifnfbmdon" /f
reg add "HKCU\Software\Policies\Microsoft\Edge\ExtensionInstallAllowlist" /v 1 /t REG_SZ /d "ndikflbmajhflfndbjblihkifnfbmdon" /f
```
**重启浏览器**后，再把 `.crx` 拖入 `chrome://extensions/`（或 `edge://extensions/`）即可正常保留。
ID 来自签名密钥（见下方「自行打包 .crx」），与仓库 `electron/utils/extensionApiCore.ts` 中的
`EXTENSION_ID` 一致；更换签名密钥时需同步更新白名单命令。

> 说明：`.crx` 与 `.zip` 都属于**旁加载**，缺点是**不会自动更新**（换版本要手动重装）。
> **Edge 加载项商店**版已上架，Edge 用户可直接从商店安装并自动更新；
> Chrome 网上应用店暂不提交（旁加载是官方保留的开发者通道，长期可用）。

### 开发者（源码目录）
1. 打开 Chrome/Edge，进入 `chrome://extensions/`
2. 打开右上角「开发者模式」
3. 点「加载已解压的扩展程序」，选择本 `extension/` 目录
4. 工具栏出现扩展图标即安装完成

### 自行打包 .crx
```bash
npm run pack:extension     # 产出 release/Aria2Desktop-Extension-v<版本>.crx
```
- 签名密钥存放在 `.crx/extension-key.pem`（已 gitignore）。**扩展 ID 由密钥决定，密钥必须固定并妥善备份**：
  丢失或更换会导致 ID 变化，已安装用户无法升级，App 侧的来源白名单也会失效。
- 首次生成后请把密钥内容加入 GitHub Secret `EXTENSION_CRX_KEY`，CI 打包时会自动使用（未配置则跳过 .crx 产物）。
- 当前扩展 ID：`ndikflbmajhflfndbjblihkifnfbmdon`（由现有密钥推出；更换密钥即改变）
- **商店版是另一个 ID**：`fmjmpbnokancjlangmmepdpdebafkngp`（应用商店用自家密钥重签，
  与上面的密钥无关；已用商店公钥反算校验过）。两者不同属预期：App 的扩展接口不按 ID 放行，
  商店版照样能连上；但用 `.crx` 装过的用户要切商店版时需**先卸载再装**（同一浏览器里
  不允许两个 ID 并存的同一扩展）。

> 图标由 **App 图标**自动生成（保证与桌面端品牌一致）：
> `build/Icon.ico` → `icons/icon16.png` / `icon48.png` / `icon128.png`，
> 换 App 图标后重跑 `node scripts/sync-extension-icons.mjs` 即可。
> manifest 里不直接引用 `.ico`：Chrome 虽支持 ICO，但 `icons` 是「尺寸 → 文件」的映射，
> 多尺寸容器需要 Chrome 自行挑帧/缩放（工具栏 24px、Windows 32px 等未声明尺寸高分屏容易糊），
> Chrome Web Store 上传也要求单独的 128×128 PNG。**不要把 `.ico` 副本放进本目录**：
> manifest 不引用它，还会随 Release 多打包 200KB+。
> 扩展版本号见 `manifest.json`，按自身节奏维护（1.0.9 起 App API 请求会带上扩展版本号，
> 便于两端版本协同排查）。当前为 **1.5.1**，与 App 的 v1.5.1 同批上架。

## 功能

- **任务总览**：任务页展示下载/上传速度与活动/等待数量，任务可按「进行中 / 失败 / 已完成」筛选，并支持暂停、继续和删除记录；在 App 里用「智能解析本页视频」发起的流媒体任务也会出现在这个列表里（带「流媒体」角标），暂停/继续/删除与 App 内同步。
- **新建下载**：任务页「新建下载」按钮打开弹窗，支持 URL / magnet、文件名、默认下载目录和请求选项。
- **网络嗅探**：嗅探页监听当前标签页的 HTTP(S) 请求，按视频 / 音频 / 图片 / 播放列表 / 其他筛选，可勾选批量下载，并提供「智能解析本页视频」交给 App 的 yt-dlp。批量发送时顶部有常驻进度条（已处理 / 总数 / 失败数），弹窗关掉再打开也能续上进度。B 站等 DASH/MSE 页面会显示「视频分片 / 音频分片」，分片不能单独下载，请用「智能解析本页视频」下载完整视频。
- **播放列表交给流媒体**：`.m3u8` / `.mpd` 会被单独识别为「播放列表」而不是普通视频分片，可一键「交给流媒体」由 App 解析清单、合并分片后保存完整视频；勾选里混有普通链接时按钮会显示「下载 N 个 · 流媒体 M 个」分别处理。
- **右键菜单**：在链接、视频、音频上右键 → 「用 Aria2 Desktop 下载」。
- **拦截浏览器下载**（可选）：开启后，浏览器发起的下载会被取消并转交 Aria2；
  若转交失败，会自动带上原文件名与来源信息重新发起浏览器下载（提示「已改由浏览器下载」），
  两边都失败时给出可手动重试的链接，避免"下载凭空消失"。
- **分类下载**：发送的下载会自动归入引擎下载目录下的分类子目录。规则来源分两级：
  1. **App 在运行时**（推荐）：扩展把链接交给 App 的本地接口（`/api/add`）——
     **你在 App 里自定义的分类规则、子目录名、自定义目录全部生效**，文件名探测与重名判断也由 App 完成，
     并且套用与 App 内新建任务**一致的下载选项**（连接数、分片大小、是否自动开始）；
  2. App 未运行时：回落到扩展内置的默认规则（Video / Music / Images / Documents / Compressed / Programs）。
- **请求选项**：新建下载弹窗可填写 User-Agent 与 Referer；Referer 会自动限制为 http(s)，发送时随任务交给 App。
- **连接管理**：配置 Aria2 RPC 主机、端口、密钥，并可一键测试连接。
- **状态指示**：弹窗顶部实时显示与引擎的连接状态；连得上但扩展被停用时也会明确提示。

## 与 App 的本地接口（推荐工作方式）

App 在运行时会在**本机回环地址**上提供一个小接口，扩展优先通过它工作——这样**分类规则以 App 为准**，
扩展不必再维护第二份规则：

| 端点 | 所需权限 | 用途 |
| --- | --- | --- |
| `POST /api/pair` | 免鉴权（仅扩展来源 + 用户确认） | 一键配对：用户点「允许」后签发受限 token |
| `GET /api/status` | 任意有效凭据 | 引擎是否运行及其版本（弹窗状态用，能区分"引擎未启动"与"接口不可达"） |
| `POST /api/add` | `download:add` | 由 App 事务化建任务：解析目录 → 重名改名 → 套用与 App 内新建**一致的下载选项** |
| `POST /api/resolve` | `download:add` | 只查询"会存到哪、叫什么"，不建任务（供界面预览等用途） |
| `GET /api/tasks` | `tasks:read` | aria2 任务快照（任务列表） |
| `POST /api/task` | `tasks:control`（pause/resume）、`tasks:delete`（remove） | 暂停 / 继续 / 从队列移除任务（remove 不删已下载文件） |
| `POST /api/stream` | `stream:control` | 把整页链接交给 App 的 yt-dlp 下载模式 |
| `GET /api/stream-tasks` | `stream:control` | 流媒体任务列表 |
| `POST /api/stream-task` | `stream:control`（pause/resume）、`tasks:delete`（remove） | 暂停 / 继续 / 移除流媒体任务（remove 不删已下载文件） |
| `POST /api/unpair` | 本次请求所用的 token | 扩展主动交还自己的凭据 |
| `POST /api/mcp` | 任意有效凭据 | MCP（Model Context Protocol）端点，供 AI 客户端驱动下载 |

**地址与鉴权**：`http://localhost:6801`（等价 `127.0.0.1`），请求头需带
`Authorization: Bearer <凭据>`。凭据有两种：一键配对签发的**受限 token**（推荐，按上表校验 scope），
或 App「设置 → RPC 安全设置」里的 **RPC 密钥**（手动配置的旧方式，视为全权）。
缺少对应 scope 时接口返回 `403 insufficient_scope`。

**安全边界**（接口只在本机可用）：
- 只监听 `127.0.0.1`，不对局域网开放；
- 未配置 RPC 密钥时接口整体不启用；
- 拒绝 http(s) 网页来源，且响应**不带 CORS 头**——网页即便知道地址也读不到内容；
- 接口只接受下载链接（http / https / ftp / sftp / magnet），**不接受任何 aria2 选项**，
  因此无法被用来向任意目录写文件或执行命令。

App 未运行时，扩展自动回落到内置规则 + 直连 aria2，功能不受影响（只是看不到你自定义的分类规则）。

## 配置说明

点扩展图标打开弹窗：

| 项 | 说明 |
| --- | --- |
| 主机 / 端口 | 默认 `localhost:6800`。连接非本机地址时，扩展会**按需**申请该地址的访问权限 |
| 密钥 | 可选项。应用首次启动会自动生成密钥，可在 Aria2 Desktop 的「设置 → RPC 安全设置」中查看 |
| 启用扩展 | 关闭后右键菜单与拦截都不生效（弹窗内仍可看到连接状态） |
| 拦截所有下载 | 见上文「拦截浏览器下载」 |
| 随任务携带页面 Cookie | 开启后从当前页面读取 Cookie 并随任务发送给 App（需 cookies 权限） |

## 权限说明（为什么需要这些权限）

| 权限 | 用途 |
| --- | --- |
| `downloads` | 拦截/取消浏览器下载，并在转交失败时重新发起 |
| `contextMenus` | 提供右键菜单项 |
| `storage` | 保存连接配置 |
| `activeTab` | 打开弹窗时读取当前标签页地址，用于网络嗅探与 Referer 兜底 |
| `notifications` | 发送"已发送/已拦截"等结果通知 |
| `clipboardRead` | 仅在你点击「从剪贴板粘贴」时读取剪贴板里的下载地址 |
| `webRequest` | 网络嗅探读取当前标签页的请求元数据（URL、方法、类型），不读取响应内容；权限不可用时嗅探页会明确提示不可用，其它功能不受影响 |
| `host_permissions`（本机） | 访问 `localhost` / `127.0.0.1` 上的 RPC |
| `optional_host_permissions`（可选） | 网络嗅探或非本机 RPC 需要时，才申请对应站点权限 |

扩展不注入任何页面脚本、不读取网页内容（网络嗅探只读取请求元数据，见上表），
也不会把数据发送到 Aria2 Desktop 之外的任何地方。

## 安全模型（威胁模型）

扩展只信任两类对端：
- **本机 Aria2 Desktop**：配对 token / 手动密钥只发给 `localhost:6801`——地址在代码里写死
  （`APP_API_BASE`），配对成功后主机也会被固定为 `localhost`，不接受远程主机；
- **本机 aria2 RPC**：默认 `localhost:6800`（可在弹窗改主机/端口，非本机地址会按需申请站点权限）。

明确不在防护范围内的情况：
- 本机已被恶意进程控制：能读 `aria2.conf` 的进程本来就能拿到明文 RPC 密钥；
- 用户主动对未知扩展点「允许」：请只在自己刚安装扩展时配对，并在确认框里核对扩展 ID 与权限范围；
- 浏览器自身被攻陷。扩展侧也会丢弃 `sender.id` 不是本扩展的运行时消息，避免被其它扩展冒充驱动。

## 依赖

- Aria2 Desktop 需要处于运行状态，且下载引擎已启动
- 默认 RPC 端点：`http://localhost:6800/jsonrpc`
