# v1.5.2 更新日志

## 🔒 安全与权限

- **Web 控制台会话隔离**：每次登录创建独立服务端会话（最多 100 个、8 小时过期），退出只吊销当前会话，不再互相顶掉；SSE 连接在会话或令牌被吊销时立即断开。
- **Web 控制台访问控制**：登录与任务接口增加速率限制；非 GET 请求校验 Origin / Referer / Host；Cookie 增加反向代理下的 Secure 判定；畸形 Cookie / Host 返回 400 而不是 500。
- **Web 控制台稳定性**：修复 allowedIps 空 CIDR 位被当成 /0 匹配全部 IPv4、localhost / ::1 规则失效的问题；SSE 增加背压和 1 MiB 慢客户端断连保护；审计日志对 URL 凭据脱敏并限制长度。
- **扩展配对收紧**：支持扩展 ID 白名单（ARIA2_EXTENSION_ALLOWED_IDS，未配置时保持兼容）；配对确认框展示扩展名称、ID、来源与实际授权范围；默认权限收窄为添加下载、读取任务、流媒体控制，删除任务需单独的 tasks:delete 权限。
- **扩展消息与配置校验**：消息处理校验发送方；保存配置时校验主机名、端口、路径与令牌格式。
- **Webhook SSRF 防护**：投递前解析 A/AAAA 并逐个校验私网、回环、链路本地与 CGNAT 地址，3xx 不再跟随；密钥反查失败时直接失败，不再降级为无签名投递。
- **插件隔离**：插件 worker 只继承白名单环境变量；插件 vm 禁用 eval / new Function；本地插件加载时复验 SHA-256 与 Ed25519 签名，升级新增权限时强制停用并提示。
- **MCP 权限**：resources/read、prompts/get 补 tasks:read 校验；tools/call 未登记作用域直接拒绝；破坏性工具继续要求 confirm。
- **IPC 与外部链接**：IPC 入口改为默认拒绝（fail-closed），处理器异常统一转成通道 failureValue 并记录日志；外部链接仅放行白名单站点；更新说明改用纯文本渲染；CSP 在 index.html 与响应头使用同一策略。
- **更新安装安全**：安装包路径必须位于临时目录；不再信任 update-state.json 中的 downloadedPath；下载冲突目标限制在下载根目录内。
- **二进制校验**：补齐 Windows x64 / ia32 两枚 aria2c.exe 的 SHA-256 审计值。

## 🛠 修复

- 修复 MV3 扩展 Service Worker 冷启动时“拦截所有下载”间歇失效的问题；移除未使用的 scripting 权限，解除配对时回收可选站点权限。
- 修复关闭主窗口且托盘被关闭后应用进程仍常驻、窗口无法再被唤出的问题；关闭窗口前先确认托盘可用。
- 修复渲染进程连续崩溃计数永不归零、稳定后偶发崩溃仍弹人工对话框的问题。
- 修复流媒体下载并发上限在检查与登记之间的竞态，超过 3 条的请求不再穿透。
- 修复自动重试不区分错误码、按任务名共享重试计数的问题，只对可恢复错误重试并按 gid 独立计数。
- 修复插件市场与插件下载跟随重定向扩大 SSRF 面、插件升级保留旧启用状态导致权限静默扩张的问题。
- 修复 Web 控制台退出登录静默失败、内部异常信息直接回显、SSE 慢客户端缓冲无上限的问题。
- 修复任务列表六个行内操作约 110 行重复样板与任务 Store 五类职责耦合（拆分为组合式函数与纯解析器，行为不变）。
- 修复 lint 配置：`--ignore-pattern .gitignore` 实际不读取 .gitignore，生成物目录被全量扫描（曾报 320,514 problems）；scripts 目录恢复 lint 覆盖，`lint` 不再默认 `--fix`，另设 `lint:fix`。
- 修复版本号脚本对 v1.5.10 等版本的前缀误判、扩展 CRX 候选路径只支持 Windows、dist 脚本缺少 `--publish never` 与引擎校验的问题。

## ⚙️ 变更

- 主进程 IpcController、extensionApiServer、webConsoleServer 按职责拆分，对外通道、签名与状态码保持不变。
- 单元测试覆盖率提升至语句 99.88% / 分支 98.29% / 函数 100% / 行 99.96%；CI 阈值提高为语句 99.5 / 分支 97 / 函数 99.5 / 行 99.5，并新增 Linux 校验作业。
- README 补充 ffmpeg 按需下载的 GPL / LGPL 说明；插件开发、Webhook 自动化、headless 与扩展文档同步实际权限模型和 CLI `--yes` 用法。

---

**完整变更对比**：https://github.com/Young-ZJ66/Aria2Desktop/compare/v1.5.1...v1.5.2

---

# v1.5.2 Release Notes

## 🔒 Security and permissions

- **Isolated Web Console sessions**: each login now gets its own server-side session (up to 100, 8-hour expiry); signing out revokes only the current session instead of logging everyone out. SSE connections close as soon as their session or token is revoked.
- **Web Console access controls**: rate limits for login and task endpoints; Origin / Referer / Host validation on non-GET requests; proxy-aware Secure cookie handling; malformed Cookie / Host values return 400 instead of 500.
- **Web Console hardening**: fixed allowedIps rules where an empty CIDR prefix matched all IPv4 addresses and localhost / ::1 rules were rejected; added SSE backpressure with a 1 MiB slow-client cutoff; audit logs redact URL credentials and cap entry size.
- **Stricter extension pairing**: optional extension-ID allowlist (ARIA2_EXTENSION_ALLOWED_IDS, backward compatible when unset); the confirmation dialog shows the extension name, ID, origin and granted scopes; default scopes are limited to adding downloads, reading tasks and stream control, while deleting tasks requires the separate tasks:delete scope.
- **Extension message and settings validation**: messages must come from the extension itself; saved settings validate host, port, path and token format.
- **Webhook SSRF protection**: before delivery, all resolved A/AAAA addresses are checked against private, loopback, link-local and CGNAT ranges; redirects are no longer followed; failed signing-key lookup now fails instead of falling back to unsigned delivery.
- **Plugin isolation**: plugin workers inherit only an allowlisted environment; the plugin VM disables eval / new Function; local plugins are re-verified against their SHA-256 and Ed25519 signature on load, and upgrades that add permissions force the plugin to stay disabled with a warning.
- **MCP permissions**: resources/read and prompts/get now require tasks:read; tools/call rejects tools without a registered scope; destructive tools still require confirm.
- **IPC and external links**: IPC entry points are now fail-closed, handler exceptions are converted to the channel failureValue and logged; external links are limited to allowlisted sites; update notes are rendered as plain text; index.html and response headers share one CSP policy.
- **Update installer safety**: installer paths must stay inside the temp directory; downloadedPath from update-state.json is no longer trusted; download-conflict targets are constrained to the download root.
- **Binary verification**: added SHA-256 values for the Windows x64 and ia32 aria2c.exe binaries.

## 🛠 Fixes

- Fixed MV3 extension interception intermittently failing when the service worker cold-starts; removed the unused scripting permission and release optional site permissions when unpairing.
- Fixed the app staying resident with no way to restore the window after closing it while the tray was disabled; the close handler now checks tray availability first.
- Fixed the renderer crash counter never resetting, which caused a manual dialog even after the app had stabilised following a later one-off crash.
- Fixed the race between the stream-download concurrency check and registration that could exceed the 3-download limit.
- Fixed auto-retry retrying non-recoverable errors and sharing counters by task name; retries now use an error-code allowlist and count per gid.
- Fixed plugin market/plugin downloads following redirects and expanding the SSRF surface, and plugin upgrades silently expanding permissions.
- Fixed Web Console sign-out failing silently, internal error messages leaking to clients, and unbounded SSE buffering for slow clients.
- Removed roughly 110 lines of duplicated task-row operations and split the task store's five responsibilities into composables and a pure parser, with unchanged behaviour.
- Fixed the lint configuration: `--ignore-pattern .gitignore` does not read .gitignore, so generated output directories were scanned (previously 320,514 problems); scripts are linted again, `lint` no longer runs `--fix` by default and `lint:fix` was added.
- Fixed version-script prefix collisions for versions such as v1.5.10, Windows-only extension CRX browser candidates, and missing `--publish never` / engine checks in dist scripts.

## ⚙️ Changes

- Split IpcController, extensionApiServer and webConsoleServer by responsibility without changing external channels, signatures or status codes.
- Raised unit-test coverage to 99.88% statements / 98.29% branches / 100% functions / 99.96% lines; CI thresholds are now 99.5 / 97 / 99.5 / 99.5, and a Linux verification job was added.
- Expanded README with the ffmpeg on-demand download and GPL / LGPL notes; synchronised plugin-development, webhook automation, headless and extension documentation with the actual permission model and CLI `--yes` usage.

---

**Full changelog**: https://github.com/Young-ZJ66/Aria2Desktop/compare/v1.5.1...v1.5.2
