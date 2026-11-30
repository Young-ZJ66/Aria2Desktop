import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

/**
 * 单元测试配置。
 *
 * 设计取舍：
 * - **扩展名用 .mts**：项目 package.json 未声明 `"type": "module"`，`.ts` 配置会被按 CJS 加载
 *   （Vite 已就此告警，未来将直接报错）；`.mts` 明确 ESM，与既有 `vite.config.mts` 保持一致。
 * - **不复用 `vite.config.mts`**：那里挂着 Vue 插件与组件自动导入，单测目标是纯逻辑模块，
 *   单独配置更轻，也避免测试被构建侧变更波及。
 * - 环境默认 `node`：覆盖 `electron/utils`、`src/shared`、`src/utils` 等无 DOM 依赖的纯逻辑。
 *   将来若要测需要 DOM 的代码，在该测试文件头加 `// @vitest-environment happy-dom` 单独切换。
 * - 测试文件与源码同目录（`*.test.ts`），并被 `tsconfig.electron.json` 排除，
 *   避免被编译进主进程产物 `dist/electron`。
 * - `scripts/**\/*.test.mjs` 一并纳入：打包产物冒烟的产物定位逻辑是纯函数，
 *   三个平台的目录命名差异最容易悄悄写错，值得单测（.mjs 无需经 TS 编译）。
 * - **覆盖率只统计可单测的主进程/渲染层纯逻辑**：入口装配（main.ts、preload.ts）与
 *   Vue 组件（.vue，需 Vue 插件才能插桩）不在 include 内，否则阈值会被统计口径而不是
 *   测试质量左右。阈值按 2026-11 实测值下设，留出小幅波动余量。
 */
export default defineConfig({
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  test: {
    include: ['electron/**/*.test.ts', 'src/**/*.test.ts', 'scripts/**/*.test.mjs'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: 'coverage',
      include: ['electron/**/*.ts', 'src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        '**/*.d.ts',
        'electron/main.ts',
        'electron/preload.ts',
        'electron/preload/**'
      ],
      // 实测（2026-11，排除脚本类 spawnSync 用例）：语句 99.88 / 分支 98.29 / 函数 100 / 行 99.96，
      // 阈值按实测值下设，留出跨平台（Windows/Linux 分支覆盖略有差异）与正常重构的轻微波动余量。
      // 剩余未覆盖项均为防御性/不可达分支。
      thresholds: {
        statements: 99.5,
        branches: 97,
        functions: 99.5,
        lines: 99.5
      }
    }
  }
})
