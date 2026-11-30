/**
 * 静态资源与 OpenAPI 文档（免鉴权）。
 *
 * 登录页、PWA 资源必须能匿名打开，否则用户没有地方输入令牌；因此这些路由
 * 刻意排在鉴权之前，且只允许 GET。响应头里的 CSP / X-Frame-Options 是页面
 * 唯一的安全兜底（没有内联脚本），不要在这里放宽。
 */
import type http from 'node:http'
import { app } from 'electron'
import { WEB_CONSOLE_CSP, WEB_CONSOLE_HTML } from '../../webConsolePage'
import {
  ICON_192_PNG_B64,
  ICON_512_PNG_B64,
  MASKABLE_192_PNG_B64,
  MASKABLE_512_PNG_B64,
  WEB_CONSOLE_MANIFEST,
  WEB_CONSOLE_SW
} from '../../webConsoleAssets'
import { buildOpenApiDocument } from '../../webConsoleOpenApi'

/** PWA 图标路由 → base64 数据 */
const ICON_ROUTES: Record<string, string> = {
  '/icon-192.png': ICON_192_PNG_B64,
  '/icon-512.png': ICON_512_PNG_B64,
  '/maskable-192.png': MASKABLE_192_PNG_B64,
  '/maskable-512.png': MASKABLE_512_PNG_B64
}

/** 只需要一个 JSON 响应能力；其余状态由调用方（路由层）管理 */
export interface StaticHost {
  sendJson(res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void
  /** 当前是否 HTTPS 监听：HTTPS 时给静态响应加 HSTS（HTTP 下加没有任何意义） */
  tlsEnabled?: boolean
}

/** 所有静态响应共用的安全头：禁止 MIME 嗅探；HTTPS 时追加 HSTS */
function securityHeaders(host: StaticHost): Record<string, string> {
  const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' }
  if (host.tlsEnabled) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'
  return headers
}

/**
 * 尝试以静态资源响应；未命中返回 false，让路由继续往下走。
 * @returns 是否已经写出响应
 */
export function servePublicAsset(host: StaticHost, pathname: string, res: http.ServerResponse): boolean {
  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(200, {
      ...securityHeaders(host),
      'Content-Type': 'text/html; charset=utf-8',
      'X-Frame-Options': 'DENY',
      // 严格 CSP：页面没有任何内联脚本/样式（全部走 data-act 事件委托与外部 hash 白名单），
      // 双重防护——meta 里也写了一份，响应头优先，避免旧缓存页面漏掉策略。
      'Content-Security-Policy': WEB_CONSOLE_CSP,
      'Referrer-Policy': 'no-referrer'
    })
    res.end(WEB_CONSOLE_HTML)
    return true
  }
  if (pathname === '/manifest.webmanifest') {
    res.writeHead(200, {
      ...securityHeaders(host),
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600'
    })
    res.end(WEB_CONSOLE_MANIFEST)
    return true
  }
  if (pathname === '/sw.js') {
    res.writeHead(200, {
      ...securityHeaders(host),
      'Content-Type': 'text/javascript; charset=utf-8',
      // 允许 SW 控制根作用域（脚本位于 /sw.js，默认作用域已经是 /，这行是显式声明）
      'Service-Worker-Allowed': '/',
      'Cache-Control': 'no-cache'
    })
    res.end(WEB_CONSOLE_SW)
    return true
  }
  const icon = ICON_ROUTES[pathname]
  if (icon) {
    res.writeHead(200, {
      ...securityHeaders(host),
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400'
    })
    res.end(Buffer.from(icon, 'base64'))
    return true
  }
  if (pathname === '/openapi.json') {
    host.sendJson(res, 200, buildOpenApiDocument(app.getVersion()), securityHeaders(host))
    return true
  }
  return false
}
