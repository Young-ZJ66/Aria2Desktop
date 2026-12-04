<template>
  <n-modal
    v-model:show="visible"
    preset="card"
    :title="t('generalSettings.startupUpdatePrompt', { version: uiStore.updateVersion })"
    style="width: 520px"
    :mask-closable="closable"
    :closable="closable"
  >
    <div class="update-dialog">
      <!-- 更新日志始终保留展示（下载过程中也不隐藏） -->
      <div v-if="uiStore.updateNotes" class="update-notes">
        <div class="update-notes-title">{{ t('generalSettings.updateNotesTitle') }}</div>
        <!-- 内容来自本项目 GitHub Releases 的 atom 订阅源，按纯文本渲染（见 notesText 的说明） -->
        <div class="update-notes-body">{{ notesText }}</div>
      </div>

      <template v-if="uiStore.updateDialogState === 'prompt'">
        <div class="update-dialog-actions">
          <n-button @click="visible = false">{{ t('generalSettings.updateLater') }}</n-button>
          <!-- macOS/Linux 不支持应用内安装：直接引导去 Release 页，不让用户走了下载流程才发现装不上 -->
          <n-button v-if="uiStore.updateManualDownload" type="primary" @click="openReleasePage">
            {{ t('generalSettings.goToReleasePage') }}
          </n-button>
          <n-button v-else type="primary" :loading="starting" @click="startUpdateDownload">
            {{ t('generalSettings.updateNow') }}
          </n-button>
        </div>
      </template>
      <template v-else-if="uiStore.updateDialogState === 'downloading'">
        <n-progress type="line" :percentage="uiStore.updatePercent" :show-indicator="true" />
        <div class="update-downloading-text">
          {{ t('generalSettings.updateDownloading', { percent: uiStore.updatePercent }) }}
        </div>
      </template>
      <template v-else>
        <!-- 未通过校验（存量 Release 无校验文件）时给出明确警示 -->
        <div v-if="checksumUnavailable" class="update-unverified-warning">
          {{ t('generalSettings.updateUnverifiedWarning') }}
        </div>
        <div class="update-downloaded-text">{{ t('generalSettings.updateDownloaded') }}</div>
        <div class="update-dialog-actions">
          <n-button :disabled="restarting" @click="visible = false">{{ t('generalSettings.updateLater') }}</n-button>
          <n-button type="primary" :loading="restarting" @click="restartToUpdate">{{ t('generalSettings.restartToUpdate') }}</n-button>
        </div>
      </template>
    </div>
  </n-modal>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useUiStore } from '@/stores/uiStore'
import { confirm, message } from '@/utils/feedback'
import { classifyUpdateError, UPDATE_ERROR_MESSAGE_KEYS } from '@/shared/updateError'
import type { UpdateStatus } from '@/types/electron'

/** GitHub Releases 页面地址（下载失败时引导用户手动下载） */
const GITHUB_RELEASES_URL = 'https://github.com/Young-ZJ66/Aria2Desktop/releases'



const uiStore = useUiStore()
const { t } = useI18n()

const visible = computed({
  get: () => uiStore.showUpdateDialog,
  set: (value: boolean) => {
    if (value) uiStore.openUpdateDialog({
      version: uiStore.updateVersion,
      notes: uiStore.updateNotes,
      state: uiStore.updateDialogState,
      manualDownload: uiStore.updateManualDownload
    })
    else uiStore.closeUpdateDialog()
  }
})

/**
 * 把主进程的英文/技术错误翻译成人话。
 * 之前这里直接把 result.error 塞进「下载更新失败：{error}」，用户看到的是
 * getaddrinfo ENOTFOUND github.com 或者 manual_download_required。
 * 认不出来的类型仍然保留原串——宁可难看，也别把排障信息丢掉。
 */
function describeUpdateError(raw?: string): string {
  const key = UPDATE_ERROR_MESSAGE_KEYS[classifyUpdateError(raw) as keyof typeof UPDATE_ERROR_MESSAGE_KEYS]
  if (!key) {
    return t('generalSettings.updateDownloadFailed', { error: raw || t('settings.unknownError') })
  }
  return t(`generalSettings.${key}`)
}

const starting = ref(false)
const restarting = ref(false)
/** 安装包未通过 SHA-256 校验（存量 Release 无校验文件）：下载页展示警示，安装前需二次确认 */
const checksumUnavailable = ref(false)

// 下载更新过程中禁止关闭对话框（mask/右上角关闭按钮均禁用），避免误关中断下载
const closable = computed(() => uiStore.updateDialogState !== 'downloading')

/**
 * 更新日志按**纯文本**渲染。
 *
 * 内容来自本项目 GitHub Releases 的 atom 订阅源，原本用正则做白名单净化后 v-html
 * 渲染。正则净化 HTML 天然不可靠（HTML 解析是上下文相关的：属性值里的 '>'、被截断
 * 的标签、注释里的闭合标签都能骗过逐条 replace），而这段文案只需要"能读"。
 * 因此改成纯文本：标签全部剥掉，只保留换行、列表符号与基本实体解码——
 * 无论远端内容被改成什么，文本节点都不可能执行脚本。
 */
const notesText = computed(() => toPlainText(uiStore.updateNotes))

/** 把 Releases 说明的 HTML 压成可读纯文本（保留段落/列表换行） */
function toPlainText(html: string): string {
  if (!html) return ''
  return html
    // 换行类标签先转成换行，避免整段文字挤成一行
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
    // 列表项加符号，剥掉标签后仍能看出层级
    .replace(/<li\b[^>]*>/gi, '• ')
    // 其余标签（含属性里的内容）整段丢弃
    .replace(/<[^>]*>/g, '')
    // 基本实体解码：顺序上 &amp; 必须最后，否则 &amp;lt; 会被解成 <
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    // 压缩空行，避免列表项之间出现大片留白
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

let unsubscribeUpdateStatus: (() => void) | null = null

// 弹窗打开时 n-modal 会自动聚焦到弹窗内第一个按钮（如"稍后"），
// 使其呈现蓝色聚焦态（被误认为悬浮样式）。弹出瞬间将焦点从按钮移开，
// 键盘 Tab 仍可正常聚焦交互
watch(
  () => uiStore.showUpdateDialog,
  (show) => {
    if (show) {
      // 每次打开都以 store 里的标记为准：检查更新复用上次下载的包时，主进程的 downloaded 推送
      // 早于弹窗挂载，「未校验」只能随 openUpdateDialog 传进来
      checksumUnavailable.value = uiStore.updateChecksumUnavailable
      requestAnimationFrame(() => {
        const el = document.activeElement as HTMLElement | null
        if (el && el !== document.body && el.tagName !== 'BODY') {
          el.blur()
        }
      })
    }
  }
)

onMounted(() => {
  // 监听主进程推送的下载进度，驱动弹窗状态
  // （下载失败不再经由 error 状态推送，统一由 startUpdateDownload 的返回值处理）
  if (window.electronAPI?.onUpdateStatus) {
    unsubscribeUpdateStatus = window.electronAPI.onUpdateStatus((status: UpdateStatus) => {
      if (status.state === 'downloading') {
        uiStore.updateDialogState = 'downloading'
        uiStore.updatePercent = Math.round(status.percent ?? 0)
      } else if (status.state === 'downloaded') {
        // 复用上次下载好的安装包时，「未校验」只随这次推送带来（没有 IPC 返回值）：
        // 只置位不清零，免得推送晚于 startUpdateDownload 的返回值到达时把警示抹掉
        if (status.checksumUnavailable === true) checksumUnavailable.value = true
        uiStore.updateDialogState = 'downloaded'
      } else if (status.state === 'available') {
        // 定时复查（主进程 24h）发现新版本：没有 IPC 返回值可拿，弹窗信息全在推送里。
        // 启动检查路径（runStartupUpdateCheck）也会触发同一次推送——靠"弹窗已开就跳过"
        // 幂等，不会双开。
        if (!uiStore.showUpdateDialog) {
          uiStore.openUpdateDialog({
            version: status.version ?? '',
            notes: status.notes,
            state: 'prompt',
            manualDownload: status.manualDownload
          })
        }
      }
    })
  }
})

onUnmounted(() => {
  unsubscribeUpdateStatus?.()
})

/** 打开 GitHub Releases 页（用于不支持应用内安装的平台，以及下载失败后的手动兜底） */
function openReleasePage() {
  // 经主进程 setWindowOpenHandler 协议白名单校验后交给系统浏览器打开
  window.open(GITHUB_RELEASES_URL, '_blank', 'noopener')
  uiStore.closeUpdateDialog()
}

// 发起下载更新
async function startUpdateDownload() {
  if (!window.electronAPI?.downloadUpdate) return
  starting.value = true
  checksumUnavailable.value = false
  uiStore.updateDialogState = 'downloading'
  uiStore.updatePercent = 0
  const result = await window.electronAPI.downloadUpdate()
  starting.value = false
  if (result.success) {
    // 下载完成但无校验文件：标记未校验状态，由下载完成页展示警示并在安装前再次确认
    checksumUnavailable.value = !!result.checksumUnavailable
  } else if (result.error) {
    // 下载失败：回到确认页（可重试），并展示失败原因与 GitHub 手动下载指引
    uiStore.updateDialogState = 'prompt'
    confirm({
      type: 'error',
      title: t('generalSettings.updateFailedTitle'),
      content: describeUpdateError(result.error),
      // 确认（蓝色）：前往 GitHub 下载；取消（灰底）：重试，右上角可关闭
      positiveText: t('generalSettings.goToReleasePage'),
      negativeText: t('common.retry'),
      onPositiveClick: () => {
        // 经主进程 setWindowOpenHandler 协议白名单校验后交给系统浏览器打开
        window.open(GITHUB_RELEASES_URL, '_blank', 'noopener')
      },
      onNegativeClick: () => {
        // 重试下载
        startUpdateDownload()
      }
    })
  }
}

// 重启更新
async function restartToUpdate() {
  // 防止重复点击（app.exit 会立即退出，但启动安装程序前有短暂延迟）
  if (restarting.value) return

  // 未校验安装包（存量 Release 无校验文件）：安装前弹确认，明确告知风险后由用户决定
  if (checksumUnavailable.value) {
    confirm({
      type: 'warning',
      title: t('generalSettings.updateUnverifiedTitle'),
      content: t('generalSettings.updateUnverifiedConfirm'),
      positiveText: t('generalSettings.stillInstall'),
      negativeText: t('common.cancel'),
      onPositiveClick: () => {
        restarting.value = true
        void installAndRestart()
      }
    })
    return
  }
  restarting.value = true
  await installAndRestart()
}

/**
 * 请求主进程退出引擎并启动安装程序。成功时进程随即退出；主进程因故中止安装
 * （如 RPC 端口被别的进程占着，不能贸然继续）时会返回 success=false——
 * 这时必须恢复按钮并把原因告诉用户，否则按钮一直转圈，界面像卡死了一样。
 */
async function installAndRestart() {
  const result = await window.electronAPI?.restartAndInstall?.()
  if (result && !result.success) {
    restarting.value = false
    message.error(t('generalSettings.updateInstallAborted', { error: result.error || t('settings.unknownError') }))
  }
}
</script>

<style scoped>
.update-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--ds-space-8);
  margin-top: var(--ds-space-16);
}

.update-notes {
  margin-bottom: var(--ds-space-12);
}

.update-notes-title {
  margin-bottom: var(--ds-space-8);
  font-size: var(--ds-text-body-size);
  font-weight: 600;
  color: var(--ds-text-strong);
}

.update-notes-body {
  padding: var(--ds-space-10) var(--ds-space-12);
  max-height: 260px;
  overflow: auto;
  font-size: var(--ds-text-small-size);
  line-height: 1.7;
  word-break: break-word;
  /* 纯文本渲染：换行与缩进由 toPlainText 生成的 \n 决定，不能靠 HTML 结构 */
  white-space: pre-wrap;
  color: var(--ds-text-muted);
  background: var(--ds-bg-sunken);
  border: 1px solid var(--ds-border-subtle);
  border-radius: var(--ds-radius-md);
}

.update-downloading-text,
.update-downloaded-text {
  margin-top: var(--ds-space-12);
  color: var(--ds-text-muted);
  font-size: var(--ds-text-body-size);
}

/* 未校验警示条：醒目但不打断下载完成主状态 */
.update-unverified-warning {
  margin-top: var(--ds-space-12);
  padding: var(--ds-space-8) var(--ds-space-12);
  border: 1px solid var(--ds-status-warning-solid);
  border-radius: var(--ds-radius-md);
  color: var(--ds-status-warning-text);
  background: var(--ds-status-warning-subtle);
  font-size: var(--ds-text-small-size);
  line-height: var(--ds-text-small-leading);
}
</style>
