/**
 * 打包器定位的用例。
 *
 * 为什么值得单测：原实现只列了 Windows 路径，macOS / Linux 上必然抛「未找到打包器」，
 * 而"本机恰好装了 Chrome"不能当验证手段。这里注入 platform 与存在性判断，
 * 把三套候选表与挑选逻辑分开钉死。
 */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { browserCandidatesFor, findBrowser } from './pack-extension-crx.mjs'

const savedBrowser = process.env.CRX_BROWSER

afterEach(() => {
  // 环境变量是全局状态，用例之间必须还原，否则会串到别的用例
  if (savedBrowser === undefined) delete process.env.CRX_BROWSER
  else process.env.CRX_BROWSER = savedBrowser
})

describe('browserCandidatesFor', () => {
  it('Windows 候选与原实现完全一致（顺序也不变）', () => {
    expect(browserCandidatesFor('win32')).toEqual([
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
    ])
  })

  it('macOS 覆盖 /Applications 与 ~/Applications 下的 Chrome / Edge / Chromium', () => {
    // 用 path.join 拼的是宿主分隔符，在 Windows 上跑单测会产生反斜杠，比对前统一成 /
    const norm = (p) => p.replace(/\\/g, '/')
    const list = browserCandidatesFor('darwin').map(norm)
    expect(list).toHaveLength(6)
    expect(list[0]).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    expect(list).toContain('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    const home = norm(path.join(os.homedir(), 'Applications'))
    expect(list).toContain(`${home}/Chromium.app/Contents/MacOS/Chromium`)
  })

  it('Linux 覆盖发行版包、微软官方包与 snap，且全是绝对路径', () => {
    const list = browserCandidatesFor('linux')
    expect(list).toContain('/usr/bin/google-chrome')
    expect(list).toContain('/usr/bin/chromium')
    expect(list).toContain('/usr/bin/microsoft-edge')
    expect(list).toContain('/snap/bin/chromium')
    // 平台混用会把 Windows 路径带到 Linux 上（反之亦然），这里直接兜住
    expect(list.every((p) => p.startsWith('/'))).toBe(true)
  })
})

describe('findBrowser', () => {
  it('CRX_BROWSER 指定的文件存在时优先使用它', () => {
    const self = fileURLToPath(import.meta.url)
    process.env.CRX_BROWSER = self
    expect(findBrowser('linux', () => true)).toBe(self)
  })

  it('CRX_BROWSER 指定的文件不存在时报错（不静默回落到候选表）', () => {
    process.env.CRX_BROWSER = 'C:/nope/chrome.exe'
    expect(() => findBrowser('linux', () => false)).toThrow(/CRX_BROWSER 指定的打包器不存在/)
  })

  it('按平台候选顺序挑第一个存在的', () => {
    delete process.env.CRX_BROWSER
    const target = '/usr/bin/chromium'
    expect(findBrowser('linux', (p) => p === target)).toBe(target)
  })

  it('候选全都不存在时给出可操作的提示', () => {
    delete process.env.CRX_BROWSER
    expect(() => findBrowser('linux', () => false)).toThrow(/未找到 Chrome \/ Edge/)
  })
})
