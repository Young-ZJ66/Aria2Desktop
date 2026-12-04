# v1.5.3 更新日志

本轮是一次代码审查后的集中修复：修正下载调度、Web 控制台、浏览器扩展、插件与更新流程中会导致数据不一致或功能失效的问题，并把“删除任务”收紧为显式授权。

## 🔒 安全与权限

- **删除任务需要显式授权**：默认配对得到的扩展权限不再包含删除任务，MCP 的删除类工具与任务接口的删除动作统一要求 `tasks:delete`。
- **配对时可选授予删除权限**：确认框新增「允许并可删除任务」，需要时显式授予；回车、Esc 与直接关闭窗口一律按拒绝处理。
- **可撤销已配对扩展**：设置页列出已配对的扩展，可随时撤销某个扩展的令牌，不必再靠扩展自行解除配对。
- **反向代理部署可用**：开启“信任代理”后按转发头校验 Host 与同源，写入类请求不再被 403 拒绝。
- 修复插件崩溃重启时沿用旧代码、无法停用的问题。

## 🛠 修复

- 修复 Web 控制台使用细粒度令牌登录后立刻 401（服务端每小时被重启、会话被清空）的问题。
- 修复 Web 控制台退出时审计日志被清空、历史记录丢失；超大请求体现在会返回 413 而不是连接重置。
- 修复审计日志截断中文时长时间占用主进程的问题。
- 修复配置多个监听文件夹后新文件永远不会被导入的问题。
- 修复在调度时间窗之外重启后，暂停任务被误记为用户暂停、时间窗内也不会自动下载的问题。
- 修复修改 RPC 端口或密钥后旧引擎被强制结束、任务中断的问题。
- 修复重启后暂停任务显示 0 B / 0% 的问题。
- 修复“打开文件 / 打开目录”在完成列表有多条任务时打开错误任务的问题。
- 修复托盘已关闭时最小化到托盘导致窗口无法再唤出的问题。
- 修复任务选项可注入 aria2 配置、历史记录过多导致数据库报错、完成规则重名覆盖文件、限速清理失败不重试等问题。
- 修复 RSS 订阅超长正则静默失效、畸形跳转地址导致请求挂起的问题。
- 修复扩展批量添加超时后重发产生重复任务、ffmpeg 自动安装跨分区失败、更新包校验状态丢失等问题。

---

**完整变更对比**：https://github.com/Young-ZJ66/Aria2Desktop/compare/v1.5.2...v1.5.3

---

# v1.5.3 Release Notes

A review-driven hardening release: it fixes defects in download scheduling, the Web Console, the browser extension, plugins and the update flow, and makes deleting tasks an explicit permission.

## 🔒 Security and permissions

- **Deleting tasks now needs an explicit grant**: default paired scopes no longer include task removal; MCP delete tools and the task endpoints require `tasks:delete`.
- **Pairing offers the delete permission**: the confirmation dialog adds “Allow + remove tasks”; Enter, Esc and closing the dialog still mean deny.
- **Paired extensions can be revoked**: the settings page lists paired extensions and revokes any token at any time.
- **Reverse-proxy deployments work**: with “trust proxy” enabled, Host and same-origin checks use the forwarded headers instead of rejecting every write with 403.
- Fixed plugin crash restarts re-activating stale code that could not be disabled.

## 🛠 Fixes

- Fixed the Web Console logging out fine-grained tokens right after login because a token bookkeeping write restarted the server and dropped every session.
- Fixed the audit log being overwritten with an empty list on exit, and oversized bodies now return 413 instead of a reset connection.
- Fixed audit truncation blocking the main process on non-ASCII text.
- Fixed watch folders: with two or more folders enabled, new files were never imported.
- Fixed paused tasks being marked as user-paused after an out-of-window restart, so they never resumed in the next window.
- Fixed the old engine being force-killed when the RPC port or secret changed, and quit/restart racing each other.
- Fixed paused tasks showing 0 B / 0% after a restart.
- Fixed “open file / open folder” opening the oldest completed task instead of the one just finished.
- Fixed a destroyed window when minimizing to a disabled tray, option values injecting newlines into aria2.conf, and history cleanup failing past 32766 rows.
- Fixed speed-limit cleanup not being retried, completion rules overwriting same-named files, and RSS regexes longer than 200 characters being silently disabled.
- Fixed duplicate tasks after extension batch timeouts, ffmpeg installs failing across filesystems, and the update checksum state being lost when reusing a downloaded package.

---

**Full changelog**: https://github.com/Young-ZJ66/Aria2Desktop/compare/v1.5.2...v1.5.3
