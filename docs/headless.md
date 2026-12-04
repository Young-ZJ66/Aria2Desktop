# Headless 服务化部署

Aria2Desktop 可以以"无头"方式常驻运行：不弹主窗口，把下载引擎和远程接口留在后台，
适合下载机、NAS、长期在线的服务器，或者只想用手机/浏览器管理的场景。

## --headless 启动参数

```
Aria2Desktop --headless
```

启动后实际行为（以当前版本为准）：

| 项目 | --headless 下的行为 |
|---|---|
| 主窗口 | 不创建（不拉起渲染进程；无 X11/Wayland 的 Linux 服务器可直接运行） |
| 托盘图标 | 不创建（无托盘菜单，避免误以为有可见入口） |
| 下载引擎（aria2） | 照常启动；启动失败时直接退出进程（不弹"继续/退出"对话框） |
| Web 控制台 | 按设置决定："启用 Web 控制台"打开时照常监听（默认端口 6802，设置 → 远程访问） |
| MCP / 浏览器扩展接口 | 照常启动（默认端口 6801，需要先设置 RPC 密钥） |
| RSS 订阅、监听文件夹 | 照常启动 |
| 限速计划、下载调度、UPnP | 照常启动 |
| 退出方式 | 关闭进程或发 SIGTERM/SIGINT，会走优雅关闭（保存会话、停服务） |

几点需要提前知道：

- **不创建主窗口。** `--headless` 下不建窗口、不拉起渲染进程，只保留下载引擎与
  后台服务，因此**完全没有图形环境的 Linux 服务器**也能直接运行，不需要 X server。
  只有旧版本（1.5.0 之前）才会创建隐藏窗口、需要虚拟显示（见下面的 `xvfb-run`）。
- **单实例限制。** 同一用户下只能跑一个实例：桌面版正在运行时再启动
  `--headless` 会立刻退出，并把已运行实例的窗口唤醒显示出来。服务化部署时请确保
  没有同用户的桌面实例在跑。
- **Web 控制台默认是关的。** 无头模式下没有界面可点，必须先在有界面的机器上打开
  "启用 Web 控制台"并设置端口、访问令牌与允许的 IP，配置才会随 settings 生效。
  推荐流程：在桌面机器上配好，用 设置 → 通用 的"导出设置"导出 JSON，
  在目标机器上再导入（敏感字段在导出时可选择是否包含）。
- **MCP / 扩展接口需要 RPC 密钥。** 设置 → RPC 与安全 里未设置密钥时，6801 接口
  整体不开放。
- **数据目录**：统一在 Electron 的 userData 目录（Linux 一般是
  `~/.config/Aria2Desktop`，Windows 是 `%APPDATA%\Aria2Desktop`），
  日志在其中的 `logs/main.log`。

## 服务化部署

### Linux：systemd user service

把 AppImage 放到固定路径（示例用 `~/Applications`），然后写一个**用户级**服务
单元 `~/.config/systemd/user/aria2desktop.service`：

```ini
[Unit]
Description=Aria2Desktop 无头下载服务
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
# 按实际路径/版本号修改；%h 是当前用户的家目录
ExecStart=%h/Applications/Aria2Desktop-1.5.0-x86_64.AppImage --headless
# 非 0 退出（崩溃、引擎启动失败）时自动重启；正常 stop 不重启
Restart=on-failure
RestartSec=5
# systemctl stop 发 SIGTERM，应用会优雅关闭引擎与 Web 控制台
KillSignal=SIGTERM
TimeoutStopSec=20
# AppImage 在只读挂载场景下需要先解包再运行，避免 FUSE 权限问题
Environment=APPIMAGE_EXTRACT_AND_RUN=1

[Install]
WantedBy=default.target
```

启用并启动：

```
systemctl --user daemon-reload
systemctl --user enable --now aria2desktop.service
# 让服务在用户未登录/未开终端时也继续运行（重启后自动拉起）
loginctl enable-linger "$USER"
systemctl --user status aria2desktop.service
journalctl --user -u aria2desktop.service -f
```

服务器上没有图形会话时**不需要**虚拟显示：无头模式不建窗口，也就不需要 X server。
只有在旧版本（1.5.0 之前），或遇到 Chromium 渲染进程相关报错时，才需要给 `ExecStart`
套一层虚拟显示：

```ini
ExecStart=/usr/bin/xvfb-run -a %h/Applications/Aria2Desktop-1.5.0-x86_64.AppImage --headless
```

> 提示：`Restart=on-failure` 只会在异常退出时重启。如果引擎启动失败（例如 aria2
> 可执行文件缺失），进程会以非 0 退出并反复重启——这时看
> `journalctl --user -u aria2desktop.service` 与 `logs/main.log` 定位原因。

### Windows：计划任务或开机启动

不需要写脚本，两种常见做法：

1. **任务计划程序**：创建任务 → 触发器选"登录时"（或"计算机启动时"，
   需要勾选"不管用户是否登录都要运行"并指定账号）→ 操作选"启动程序"，
   程序填 `Aria2Desktop.exe`，参数填 `--headless`；在"设置"里勾选
   "如果任务失败，按以下频率重新启动"。
2. **启动文件夹**：给 `Aria2Desktop.exe` 建一个快捷方式，目标加上
   `--headless`，放进 `shell:startup`。简单，但只在该用户登录后运行。

无论哪种方式都要注意单实例限制：不要让桌面版同时自动启动，否则谁先拿到锁谁活。

## 远程访问安全

两个端口的定位不同：

| 端口 | 用途 | 鉴权 |
|---|---|---|
| 6801 | MCP / 浏览器扩展接口（`/api/mcp`） | RPC 密钥（Bearer） |
| 6802 | Web 控制台（手机/浏览器页面、`/api/*`） | 浏览器登录后用 HttpOnly 签名会话 Cookie；API/CLI 用访问令牌（Bearer），令牌分 scopes |

### 推荐：SSH 端口转发

默认情况下 Web 控制台只监听 `127.0.0.1`。最省事也最安全的用法是**不开放任何
端口**，用 SSH 隧道把本机端口映射过去：

```
# Web 控制台：本机 6802 -> 服务器 127.0.0.1:6802
ssh -N -L 6802:127.0.0.1:6802 user@host

# MCP / CLI 接口：本机 6801 -> 服务器 127.0.0.1:6801
ssh -N -L 6801:127.0.0.1:6801 user@host

# 两个一起转发
ssh -N -L 6802:127.0.0.1:6802 -L 6801:127.0.0.1:6801 user@host
```

隧道建立后，本机浏览器打开 `http://127.0.0.1:6802`，CLI 用
`--url http://127.0.0.1:6801`，和在本机运行完全一样，公网看不到任何端口。
Windows 上可以用 `ssh -L ...` 同样命令（Windows 10/11 自带 OpenSSH 客户端）。

### 必须直连时

如果确实要让局域网内的手机直接访问（不经过 SSH），至少做到：

- **必须启用 TLS**：填写 allowedIps 后服务会监听 `0.0.0.0`，此时必须同时配置
  `tlsCertPath` 与 `tlsKeyPath`（PEM 证书/私钥），否则服务拒绝启动；纯 HTTP 只允许
  监听 `127.0.0.1`/`::1`。手机访问请用 `https://192.168.1.10:6802`，自签证书需先
  在手机上信任。
- **填 allowedIps**：设置 → 远程访问 的"允许的 IP"填具体网段，
  例如 `192.168.1.0/24`。留空时只监听 `127.0.0.1`；只接受 IPv4 地址、IPv4 CIDR，
  以及 `localhost`/`::1` 这类本机回环写法；不接受其他主机名与 IPv6 CIDR，也不能写
  空前缀（如 `192.168.1.0/`）。任何非法规则都会让服务拒绝启动，列表要写窄，不要写
  `0.0.0.0/0`。
- **用强令牌**：主令牌等价于管理员权限，长度至少 16 个字符，且服务端会拒绝全相同
  字符或常见弱值（如 `0000000000000000`）；需要给不同客户端分权时，在"API 令牌"
  里按 scopes（`tasks:read`、`tasks:write`、`tasks:control`、`audit:read`、
  `admin`）分别签发，手机只给读和必要写权限。
- **防火墙收口**：只放行内网来源到 6802（以及需要时的 6801），例如
  `sudo ufw allow from 192.168.1.0/24 to any port 6802 proto tcp`；
  公网 IP 一律不要直接暴露这两个端口。
- **更稳妥的做法**：前面加一层反向代理（Nginx/Caddy）做 TLS 与访问控制，
  只反代 `127.0.0.1:6802`，用 HTTPS + 基本认证兜一层。若由反向代理终止 TLS，
  需在 settings.json 的 `webConsole.trustProxy` 显式设为 `true`，服务端才会信任
  `X-Forwarded-Proto: https` 并为会话 Cookie 加 `Secure`；allowedIps 仍应只含回环
  地址，不要因此放开 `0.0.0.0/0`。
- **反代要保留原始 Host**：控制台按请求的 `Host` 做同源校验。反代把 `Host` 改写成
  `127.0.0.1:6802` 时，浏览器带 Cookie 的写请求会因 Origin 与 Host 不一致被
  `403 origin_mismatch` 拒绝。Nginx 需配 `proxy_set_header Host $host;`（或透传
  `X-Forwarded-Host`，服务端取第一个值）；Caddy 默认保留 Host。服务端只在 `trustProxy`
  开启、且 TCP 对端是本机回环地址（代理与本程序同机）时才采信 `X-Forwarded-Host`，
  其它来源的转发头一律忽略，外部客户端无法伪造。已知取舍：此时来自回环地址的直连
  请求不再套用本机地址名单，只靠会话 Cookie 与同源校验把关。

## Web 控制台的实时推送、离线快照与通知

页面打开后的行为：

| 能力 | 说明 |
|---|---|
| 实时推送 | 登录后自动建立一条 Server-Sent Events 长连接（`GET /api/events`，浏览器用会话 Cookie 鉴权，API 客户端也可用 Bearer；权限与 `/api/status` 相同：`tasks:read`）。任务有变化时服务端立即推送一帧，页面不再依赖 3 秒轮询；每次推送前会复检会话是否仍有效，`DELETE /api/session` 吊销当前会话后对应流会立即关闭。连接断开时自动回退到轮询并在恢复后重连 |
| 并发上限 | 同一进程最多 8 条事件流，第 9 条返回 `503 too_many_streams`（多开的标签页共用一个令牌时要留意） |
| 离线快照 | 每次拿到状态都存在浏览器 `localStorage`。断网时页面不清令牌、不退回登录页，顶部显示琥珀色横幅「离线模式：显示 HH:MM 缓存的快照」并保留最后的任务列表，恢复后横幅自动消失 |
| 系统通知 | 页面右上「开启通知」按钮（需要浏览器授予通知权限）。任务完成或出错时弹系统通知；页面关闭后不会推送——没有 Web Push，也没有推送服务 |
| 队列只读视图 | 任务区上方展示队列设置（最大并发、失败重试次数与间隔）与等待中的任务及各自位置。只读：改并发数与重试策略要回桌面端设置页，Web 端不提供写入口 |

几点注意：

- **登录会话互相独立。** 每个浏览器登录都会建立独立会话（HttpOnly 签名 Cookie，默认 8 小时有效）；同一令牌可在多台设备同时登录，退出登录只吊销当前会话，不会把其他设备顶掉。服务端调用 `stop()` 或重启后所有会话失效，需要重新登录。
- **通知只在安全上下文可用。** `http://127.0.0.1:6802`、`http://localhost:6802` 和 HTTPS 都算安全上下文；用局域网 IP 直连（`http://192.168.1.10:6802`）时浏览器不提供 Notification，按钮不会出现。需要通知就用 SSH 隧道或反向代理 HTTPS。
- **快照是浏览器本地的。** 换浏览器、换设备或清了站点数据就没有上次的状态；它只是让断网时页面不至于一片空白，不是服务端缓存。
- **页面外壳有 Service Worker 缓存。** 版本升级后缓存键会递增，首次打开会重新拉取新的页面；若仍看到旧界面，强制刷新一次（Ctrl+F5）即可。

## 与 MCP / CLI 组合

MCP、CLI、Webhook 三个入口的对照表、鉴权方式与 Webhook 签名/重试策略见
[automation-cli-webhook.md](automation-cli-webhook.md)。CLI 的接口地址可用
`--url` 或环境变量 `ARIA2_DESKTOP_URL` 覆盖，这正是连接远端无头实例的方式：

```
export ARIA2_DESKTOP_SECRET="<服务器上设置 → RPC 与安全 里的 RPC 密钥>"
export ARIA2_DESKTOP_URL="http://127.0.0.1:6801"   # SSH 隧道场景
```

**例子 1：查询下载队列**（走隧道，或把 `ARIA2_DESKTOP_URL` 指向服务器内网地址）

```
# 正在下载的任务
node scripts/aria2-desktop-cli.mjs list active

# 等待中的任务，以及全局速度/数量统计
node scripts/aria2-desktop-cli.mjs list waiting
node scripts/aria2-desktop-cli.mjs stats

# 直接指定远端地址，不依赖环境变量
node scripts/aria2-desktop-cli.mjs --url http://127.0.0.1:6801 list all
```

**例子 2：往远端实例添加任务**

```
# 简写形式：多个 URL 逐个下发，--fileName 可选
node scripts/aria2-desktop-cli.mjs add "https://example.com/file.iso" --fileName "file.iso"

# 磁力链接
node scripts/aria2-desktop-cli.mjs add "magnet:?xt=urn:btih:<hash>"

# 等价的原生工具调用形式
node scripts/aria2-desktop-cli.mjs call add_download \
  '{"url":"https://example.com/file.iso","fileName":"file.iso"}'
```

> 目标目录不由 CLI 指定：分类目录与重名处理都由应用按用户设置决定（设置 → 下载 → 分类目录），
> 这也是 `add` 不接受 `--dir` 的原因。

同样的调用也可以直接走 JSON-RPC（等价于 MCP 客户端的行为）：

```
curl -s http://127.0.0.1:6801/api/mcp \
  -H "Authorization: Bearer $ARIA2_DESKTOP_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_tasks","arguments":{"status":"active"}}}'
```
