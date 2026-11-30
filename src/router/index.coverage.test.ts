import { describe, expect, it, vi } from 'vitest'

interface CapturedRouterOptions {
  history: unknown
  routes: Array<{
    path: string
    name?: string
    component?: () => Promise<unknown>
  }>
}

const h = vi.hoisted(() => ({ options: null as unknown as CapturedRouterOptions }))

vi.mock('vue-router', () => ({
  createWebHashHistory: () => 'hash-history',
  createRouter: (options: CapturedRouterOptions) => {
    h.options = options
    return { options }
  }
}))

vi.mock('@/views/TaskList.vue', () => ({ default: { name: 'TaskList' } }))
vi.mock('@/views/QueueView.vue', () => ({ default: { name: 'QueueView' } }))
vi.mock('@/views/Status.vue', () => ({ default: { name: 'Status' } }))
vi.mock('@/views/InstancesView.vue', () => ({ default: { name: 'InstancesView' } }))
vi.mock('@/views/BtInsights.vue', () => ({ default: { name: 'BtInsights' } }))
vi.mock('@/views/AutomationView.vue', () => ({ default: { name: 'AutomationView' } }))
vi.mock('@/views/WorkflowView.vue', () => ({ default: { name: 'WorkflowView' } }))

const router = (await import('./index')).default as unknown as { options: CapturedRouterOptions }
const pageRoutes = router.options.routes.filter((item) => item.name)

describe('路由懒加载函数', () => {
  it('识别到全部 8 个页面路由', () => {
    expect(pageRoutes.map((item) => item.name).sort()).toEqual([
      'automation', 'bt-insights', 'completed', 'downloading',
      'instances', 'queue', 'status', 'workflow'
    ])
  })

  it.each(pageRoutes.map((item) => [item.name as string, item] as const))(
    '页面 %s 的 component() 返回 Promise 且能解析到视图组件',
    async (_name, item) => {
      expect(typeof item.component).toBe('function')
      const pending = item.component!()
      expect(pending).toBeInstanceOf(Promise)
      const mod = await pending
      expect(mod).toBeTruthy()
      expect((mod as { default?: unknown }).default).toBeTruthy()
    }
  )

  it('不同页面解析出各自的组件（不是同一个模块串台）', async () => {
    const names = new Map<string, unknown>()
    for (const item of pageRoutes) {
      const mod = (await item.component!()) as { default: { name?: string } }
      names.set(item.name as string, mod.default?.name)
    }
    expect(names.get('downloading')).toBe('TaskList')
    expect(names.get('completed')).toBe('TaskList')
    expect(names.get('queue')).toBe('QueueView')
    expect(names.get('workflow')).toBe('WorkflowView')
  })
})
