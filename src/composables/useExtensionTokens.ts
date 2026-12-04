/**
 * 已配对扩展令牌管理（设置页「浏览器扩展」卡片）。
 *
 * 列表与撤销经 IPC 落到主进程 ExtensionApiServer 的 listPairedExtensions / revokeExtension；
 * 这里只负责两件事：旧版 preload 没有这两个方法时静默降级（升级后未重启的窗口），
 * 以及失败时保留上一次列表并留下错误原因，页面只管展示与提示。
 */
import { ref } from 'vue'
import type { PairedExtension } from '@/types/electron'

export function useExtensionTokens() {
  const paired = ref<PairedExtension[]>([])
  /** 最近一次加载 / 撤销失败的原始错误，由页面决定要不要提示 */
  const error = ref<unknown>(null)

  /** 读取已配对扩展；返回 false 表示没拿到（方法缺失或调用失败），此时保留上一次的列表 */
  async function load(): Promise<boolean> {
    const api = window.electronAPI
    // 防御：旧版 preload 没有该方法（升级后未重启时会走到这里）
    if (typeof api?.listPairedExtensions !== 'function') return false
    try {
      const rows = await api.listPairedExtensions()
      if (!Array.isArray(rows)) {
        // 未授权或主进程读取失败（如令牌文件损坏）：如实报告失败，不要把"没读到"显示成"没有已配对扩展"
        error.value = rows
        return false
      }
      paired.value = rows
      error.value = null
      return true
    } catch (caught) {
      error.value = caught
      return false
    }
  }

  /**
   * 撤销某扩展的全部配对凭据。
   * 返回 false 表示没撤成（方法缺失 / 该扩展已没有配对记录 / 调用失败）；成功时同步把它从列表移除。
   */
  async function revoke(extensionId: string): Promise<boolean> {
    const api = window.electronAPI
    if (typeof api?.revokePairedExtension !== 'function') return false
    try {
      const removed = await api.revokePairedExtension(extensionId)
      if (!removed) {
        // 记录已不存在（比如刚在别处撤销过）：刷新列表，如实报告失败而不是假装成功
        await load()
        return false
      }
      paired.value = paired.value.filter((item) => item.extensionId !== extensionId)
      return true
    } catch (caught) {
      error.value = caught
      return false
    }
  }

  return { paired, error, load, revoke }
}
