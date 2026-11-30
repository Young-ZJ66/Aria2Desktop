/**
 * 打包配置的回归用例。
 *
 * 为什么值得单测：build/ 只放构建期资源（图标、NSIS 脚本），运行时图标由 extraResources
 * 拷到 process.resourcesPath（见 electron/utils/resolvePaths.ts 的 resolveIconPath），
 * 所以它不该再被 build.files 打进 asar 里重复一份。这条约束一旦被"顺手加回来"，
 * 只有真正跑打包才会发现，所以用测试钉住。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const build = pkg.build || {}

/** extraResources 里是否存在某条 from→to 映射（条目可能带 filter 等额外字段） */
function hasExtraResource(list, from, to) {
  return (list || []).some((entry) => entry && entry.from === from && entry.to === to)
}

describe('package.json 的 build 配置', () => {
  it('files 不再包含 build/（构建期资源不进 asar）', () => {
    const offenders = (build.files || []).filter((pattern) => pattern.startsWith('build/'))
    expect(offenders).toEqual([])
  })

  it('files 仍包含运行时必需的 dist 与 node_modules', () => {
    expect(build.files).toContain('dist/**/*')
    expect(build.files).toContain('node_modules/**/*')
  })

  it('resources/ 下不再留不会被读取的 aria2.conf 副本', () => {
    // 运行时配置由 electron/utils/aria2ConfigManager.ts 的 createDefaultConfig() 生成到 userData，
    // 仓库里这份"参考配置"从不参与打包也没人读，留着只会误导后来的改配置的人。
    expect(fs.existsSync(path.join(repoRoot, 'resources', 'aria2.conf'))).toBe(false)
  })

  it('三平台仍通过 extraResources 把图标映射到 resourcesPath 根目录', () => {
    // 打包态 resolveIconPath 直接读 process.resourcesPath 下的 Icon.ico / icon.png
    expect(hasExtraResource(build.win?.extraResources, 'build/Icon.ico', 'Icon.ico')).toBe(true)
    expect(hasExtraResource(build.mac?.extraResources, 'build/icon.png', 'icon.png')).toBe(true)
    expect(hasExtraResource(build.linux?.extraResources, 'build/icon.png', 'icon.png')).toBe(true)
  })
})
