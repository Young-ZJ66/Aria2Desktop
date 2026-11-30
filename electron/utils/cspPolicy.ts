/**
 * 渲染层内容安全策略（唯一事实来源）。
 *
 * 策略存在两处下发点，必须完全一致：
 * 1. 主进程 `WindowController.setupCsp()` 的 onHeadersReceived（http(s) 响应，开发环境）；
 * 2. `index.html` 的 `<meta http-equiv="Content-Security-Policy">`（生产 file:// 页面，
 *    webRequest 不覆盖 file://，只能靠 meta 兜底）。
 *
 * 历史上这两处各写各的：meta 放开了 `img-src blob:`、`font-src`、`object-src`、
 * `base-uri`，主进程那份只有前四个指令，connect-src 也窄到只认 localhost。
 * 两边不一致意味着"哪份生效"决定了实际防护面，而生效的是哪份取决于加载方式——
 * 这种差异没人能持续记住。`cspPolicy.test.ts` 会读取 index.html 比对两者，
 * 改一处忘另一处会直接测试失败。
 *
 * connect-src 必须放开任意 http/https/ws/wss：下载管理器要连接用户自己配置的
 * 远程 aria2 实例（地址由用户在设置里输入，渲染层用 WebSocket 直连 RPC）。
 */
export const CSP_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self' data:; " +
  "connect-src http: https: ws: wss:; object-src 'none'; base-uri 'self'"
