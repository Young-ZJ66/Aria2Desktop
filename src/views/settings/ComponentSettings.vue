<template>
  <SettingsPage
    :title="t('nav.componentSettings')"
  >
    <!-- 外部下载组件：安装入口集中在这里，流媒体页只做状态提示 -->
    <n-card :title="t('settings.components.groupTools')" class="setting-group">
      <div class="component-item">
        <div class="component-info">
          <div class="component-head">
            <TipLabel :label="t('settings.components.ytdlpName')" :tip="t('settings.components.ytdlpDesc')" class="component-name" />
            <n-tag size="small" :type="componentStore.ytdlp.available ? 'success' : 'default'" :title="statusText(componentStore.ytdlp)">
              <span class="component-status-text">{{ statusText(componentStore.ytdlp) }}</span>
            </n-tag>
          </div>
          <!-- 版本单独一行完整展示：构建号可能很长，放进状态标签会被截断 -->
          <p v-if="componentStore.ytdlp.available && componentStore.ytdlp.version" class="component-version">
            {{ t('settings.components.versionLine', { version: componentStore.ytdlp.version }) }}
          </p>
          <p
            v-if="componentStore.ytdlp.checked && !componentStore.ytdlp.available && !componentStore.ytdlp.installable"
            class="component-hint"
          >
            {{ t('newTask.streamYtdlpUnsupported') }}
          </p>
          <n-progress
            v-if="componentStore.ytdlp.installing && componentStore.ytdlp.installPercent > 0"
            type="line"
            :percentage="componentStore.ytdlp.installPercent"
            :height="5"
            :show-indicator="false"
            class="component-progress"
          />
        </div>
        <div class="component-actions">
          <n-button
            v-if="!componentStore.ytdlp.available && componentStore.ytdlp.installable"
            :loading="componentStore.ytdlp.installing"
            :disabled="componentStore.ytdlp.installing"
            @click="installYtdlp"
          >
            {{ componentStore.ytdlp.installing
              ? t('newTask.streamYtdlpInstalling')
              : t('newTask.streamYtdlpInstall', { size: componentStore.ytdlp.approxSizeMB ?? '—' }) }}
          </n-button>
          <n-space v-else-if="componentStore.ytdlp.available" :size="8">
            <n-button
              v-if="updateState.ytdlp.available"
              size="small"
              :loading="componentStore.ytdlp.installing"
              :disabled="componentStore.ytdlp.installing"
              @click="installYtdlp"
            >
              {{ t('settings.components.updateTo', { version: updateState.ytdlp.latest }) }}
            </n-button>
            <n-button
              v-else
              size="small"
              :loading="updateState.ytdlp.checking"
              @click="checkUpdate('ytdlp')"
            >
              {{ t('settings.components.checkUpdate') }}
            </n-button>
            <n-button size="small" :loading="componentStore.ytdlp.checking" @click="componentStore.checkYtdlp(true)">
              {{ t('settings.components.recheck') }}
            </n-button>
          </n-space>
        </div>
      </div>

      <n-divider class="component-divider" />

      <div class="component-item">
        <div class="component-info">
          <div class="component-head">
            <TipLabel :label="t('settings.components.ffmpegName')" :tip="t('settings.components.ffmpegDesc')" class="component-name" />
            <n-tag size="small" :type="componentStore.ffmpeg.available ? 'success' : 'default'" :title="statusText(componentStore.ffmpeg)">
              <span class="component-status-text">{{ statusText(componentStore.ffmpeg) }}</span>
            </n-tag>
          </div>
          <p v-if="componentStore.ffmpeg.available && componentStore.ffmpeg.version" class="component-version">
            {{ t('settings.components.versionLine', { version: componentStore.ffmpeg.version }) }}
          </p>
          <p
            v-if="componentStore.ffmpeg.checked && !componentStore.ffmpeg.available && !componentStore.ffmpeg.installable"
            class="component-hint"
          >
            {{ t('newTask.streamFfmpegManual') }}
          </p>
          <n-progress
            v-if="componentStore.ffmpeg.installing && componentStore.ffmpeg.installPercent > 0"
            type="line"
            :percentage="componentStore.ffmpeg.installPercent"
            :height="5"
            :show-indicator="false"
            class="component-progress"
          />
        </div>
        <div class="component-actions">
          <n-button
            v-if="!componentStore.ffmpeg.available && componentStore.ffmpeg.installable"
            :loading="componentStore.ffmpeg.installing"
            :disabled="componentStore.ffmpeg.installing"
            @click="installFfmpeg"
          >
            {{ componentStore.ffmpeg.installing
              ? t('newTask.streamFfmpegInstalling')
              : t('newTask.streamFfmpegInstall', { size: componentStore.ffmpeg.approxSizeMB ?? '—' }) }}
          </n-button>
          <n-space v-else-if="componentStore.ffmpeg.available" :size="8">
            <n-button
              v-if="updateState.ffmpeg.available"
              size="small"
              :loading="componentStore.ffmpeg.installing"
              :disabled="componentStore.ffmpeg.installing"
              @click="installFfmpeg"
            >
              {{ t('settings.components.updateTo', { version: updateState.ffmpeg.latest }) }}
            </n-button>
            <n-button
              v-else
              size="small"
              :loading="updateState.ffmpeg.checking"
              @click="checkUpdate('ffmpeg')"
            >
              {{ t('settings.components.checkUpdate') }}
            </n-button>
            <n-button size="small" :loading="componentStore.ffmpeg.checking" @click="componentStore.checkFfmpeg(true)">
              {{ t('settings.components.recheck') }}
            </n-button>
          </n-space>
        </div>
      </div>
    </n-card>

    <!-- 浏览器扩展：一键跳到商店安装（链接与"是否已上架"的判断见 shared/extensionStore） -->
    <n-card class="setting-group">
      <template #header>
        <TipLabel :label="t('settings.rpc.groupExtension')" :tip="t('settings.rpc.extensionDesc')" />
      </template>
      <n-space align="center" :size="12">
        <n-button :disabled="!storeUrlReady" @click="openExtensionStore">
          <template #icon>
            <n-icon><ExtensionPuzzleOutline /></n-icon>
          </template>
          {{ t('settings.rpc.getExtension') }}
        </n-button>
        <span v-if="!storeUrlReady" class="pending-hint">{{ t('settings.rpc.storePending') }}</span>
      </n-space>
      <!-- 连接状态：扩展每次调用都带版本头，据此判断"商店里是不是已经出了新版" -->
      <p class="extension-status" :class="`is-${extensionStatusTone}`">
        <span class="extension-status-text">{{ extensionStatusText }}</span>
        <n-button text size="tiny" class="extension-status-refresh" :loading="extensionStatusLoading" @click="refreshExtensionStatus">
          {{ t('settings.rpc.extensionStatusRefresh') }}
        </n-button>
      </p>
      <!-- 已配对扩展：有配对记录时列出并可撤销；撤销后该扩展需重新配对才能继续调用本地接口 -->
      <div v-if="pairedExtensions.length > 0" class="extension-paired">
        <span class="extension-paired-title">{{ t('settings.rpc.pairedExtensions') }}</span>
        <ul class="extension-paired-list">
          <li v-for="item in pairedExtensions" :key="item.extensionId" class="extension-paired-item">
            <span class="extension-paired-name" :title="item.extensionId">{{ item.extensionName || item.extensionId }}</span>
            <span class="extension-paired-origin" :title="item.origin">{{ item.origin }}</span>
            <n-button
              text
              size="tiny"
              type="error"
              class="extension-paired-revoke"
              :loading="revokingExtensionId === item.extensionId"
              :disabled="revokingExtensionId !== ''"
              @click="revokePaired(item)"
            >
              {{ t('settings.rpc.pairedRevoke') }}
            </n-button>
          </li>
        </ul>
        <span class="extension-paired-hint">{{ t('settings.rpc.pairedRevokeHint') }}</span>
      </div>
    </n-card>

    <!-- MCP：让 AI 助手（Claude Desktop / Cursor 等）直接驱动下载 -->
    <n-card class="setting-group">
      <template #header>
        <TipLabel :label="t('settings.rpc.groupMcp')" :tip="mcpGroupTip" />
      </template>
      <div class="mcp-code-wrap">
        <code class="mcp-endpoint">{{ mcpEndpoint }}</code>
        <n-button
          class="mcp-copy-btn"
          size="tiny"
          quaternary
          :circle="copiedTarget !== 'endpoint'"
          :aria-label="t('settings.rpc.mcpCopyEndpoint')"
          @click="copyText(mcpEndpoint, 'endpoint')"
        >
          <template #icon>
            <n-icon>
              <CheckmarkOutline v-if="copiedTarget === 'endpoint'" />
              <CopyOutline v-else />
            </n-icon>
          </template>
          <template v-if="copiedTarget === 'endpoint'">{{ t('settings.rpc.mcpCopied') }}</template>
        </n-button>
      </div>
      <div class="mcp-config-toolbar">
        <n-radio-group v-model:value="mcpConfigMode" size="small" class="mcp-config-switch">
          <n-radio-button value="sample">{{ t('settings.rpc.mcpSampleTab') }}</n-radio-button>
          <n-radio-button value="current">{{ t('settings.rpc.mcpCurrentTab') }}</n-radio-button>
        </n-radio-group>
        <span v-if="mcpConfigMode === 'current' && !currentRpcSecret" class="mcp-config-note">
          {{ t('settings.rpc.mcpSecretMissing') }}
        </span>
      </div>
      <div class="mcp-code-wrap mcp-json-wrap">
        <pre class="mcp-json">{{ mcpConfigText }}</pre>
        <n-button
          class="mcp-copy-btn"
          size="tiny"
          quaternary
          :circle="copiedTarget !== 'config'"
          :aria-label="t('settings.rpc.mcpCopyConfig')"
          @click="copyText(mcpConfigText, 'config')"
        >
          <template #icon>
            <n-icon>
              <CheckmarkOutline v-if="copiedTarget === 'config'" />
              <CopyOutline v-else />
            </n-icon>
          </template>
          <template v-if="copiedTarget === 'config'">{{ t('settings.rpc.mcpCopied') }}</template>
        </n-button>
      </div>
    </n-card>
  </SettingsPage>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { CheckmarkOutline, CopyOutline, ExtensionPuzzleOutline } from '@vicons/ionicons5'
import { message } from '@/utils/feedback'
import SettingsPage from '@/components/settings/SettingsPage.vue'
import TipLabel from '@/components/settings/TipLabel.vue'
import { useComponentStore, type ComponentStatus } from '@/stores/componentStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { withMinimumDuration } from '@/composables/useMinimumLoading'
import { useExtensionTokens } from '@/composables/useExtensionTokens'
import type { PairedExtension } from '@/types/electron'
import { EXTENSION_STORE_URL, isExtensionStoreAvailable } from '@/shared/extensionStore'
import {
  MIN_SUPPORTED_EXTENSION_VERSION,
  isExtensionOutdated,
  type ExtensionConnection
} from '@/shared/extensionVersion'
import { classifyUpdateError, COMPONENT_ERROR_MESSAGE_KEYS } from '@/shared/updateError'

const { t } = useI18n()
const componentStore = useComponentStore()
const settingsStore = useSettingsStore()

/**
 * MCP 分组说明：把"能做什么"和"鉴权用哪个密钥"合并成组标题问号的内容。
 * 原先两段正文提示占了整块版面，实际只在第一次配置时需要读一遍。
 */
const mcpGroupTip = computed(() => `${t('settings.rpc.mcpDesc')}\n\n${t('settings.rpc.mcpAuthHint')}`)

/**
 * 组件下载失败的提示：先认清是不是"连不上 GitHub / 被限流 / 这个标签没有该平台的包"，
 * 认识就把技术串换成人话（原串仍附在后面，方便排查），认不出才原样给出去。
 * 之前这里直接把 `getaddrinfo ENOTFOUND github.com` 甩给用户。
 */
function describeComponentFailure(fallbackKey: string, raw?: string): string {
  const key = COMPONENT_ERROR_MESSAGE_KEYS[classifyUpdateError(raw)]
  // 认不出就原样给出去：组件名已经由 fallbackKey 的句子带着，这里只替换原因部分
  if (!key) return t(fallbackKey, { error: raw || '' })
  const reason = t(`settings.components.${key}`)
  return t(fallbackKey, { error: raw ? `${reason}（${raw}）` : reason })
}

// 商店入口是否可用（扩展已于 2026-10-14 上架，即为 true；若商店下架，把它改回 false
// 按钮就会回到「置灰 + 提示」，见 shared/extensionStore）
const storeUrlReady = isExtensionStoreAvailable()

// ---------- MCP（AI 助手接入）----------
// 端点固定在扩展本地接口（端口与 electron/utils/extensionApiCore 一致），
// Bearer 鉴权用当前 RPC 密钥；示例保留占位符，当前配置自动填入真实密钥。
const mcpEndpoint = 'http://localhost:6801/api/mcp'
const currentRpcSecret = computed(() => (settingsStore.settings?.aria2?.secret ?? '').trim())
const mcpConfigMode = ref<'sample' | 'current'>('current')
function buildMcpConfig(secret: string): string {
  return `{
  "mcpServers": {
    "aria2-desktop": {
      "type": "http",
      "url": "${mcpEndpoint}",
      "headers": { "Authorization": "Bearer ${secret}" }
    }
  }
}`
}
const mcpConfigText = computed(() => {
  const secret = mcpConfigMode.value === 'current' && currentRpcSecret.value
    ? currentRpcSecret.value
    : `<${t('settings.rpc.mcpSecretPlaceholder')}>`
  return buildMcpConfig(secret)
})

/** 最近一次复制目标：按钮内显示「已复制」约 1.8 秒，不使用全局消息横幅 */
const copiedTarget = ref<'endpoint' | 'config' | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

async function copyText(text: string, target: 'endpoint' | 'config'): Promise<void> {
  try {
    const api = window.electronAPI
    if (api?.writeClipboard) {
      await api.writeClipboard(text)
    } else {
      await navigator.clipboard.writeText(text)
    }
    copiedTarget.value = target
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      copiedTarget.value = null
      copiedTimer = null
    }, 1800)
  } catch {
    message.error(t('settings.unknownError'))
  }
}

onMounted(() => {
  // 首次进入才真正执行检测；之后复用 store 里已检测的结果
  void componentStore.checkYtdlp()
  void componentStore.checkFfmpeg()
  void refreshExtensionStatus()
  void refreshPairedExtensions()
})

/** 扩展最近一次连接：主进程在每次已鉴权的扩展调用后更新，这里只是取快照 */
const extensionStatus = ref<{ appVersion: string; connection: ExtensionConnection } | null>(null)
const extensionStatusLoading = ref(false)

const extensionStatusText = computed(() => {
  const snapshot = extensionStatus.value
  // lastSeenAt 为 null = 装好应用后还没被扩展调用过；不是错误，只是没配对或没打开过
  if (!snapshot || snapshot.connection.lastSeenAt === null) {
    return t('settings.rpc.extensionStatusNever')
  }
  const { version } = snapshot.connection
  // 旧版扩展不带 X-Extension-Version：只能确认连上了，判断不了新旧
  if (!version) return t('settings.rpc.extensionStatusUnknown')
  if (isExtensionOutdated(version)) {
    return t('settings.rpc.extensionStatusOutdated', {
      extension: version,
      required: MIN_SUPPORTED_EXTENSION_VERSION
    })
  }
  return t('settings.rpc.extensionStatusSeen', { version })
})

/** 只有"确认落后"才用警告色；未知/未连接保持中性，避免设置页到处是橙色 */
const extensionStatusTone = computed(() => {
  const snapshot = extensionStatus.value
  if (!snapshot?.connection.version) return 'idle'
  return isExtensionOutdated(snapshot.connection.version) ? 'warn' : 'ok'
})

async function refreshExtensionStatus() {
  const api = window.electronAPI
  // 防御：旧版 preload 没有该方法（升级后未重启时会走到这里）
  if (typeof api?.getExtensionStatus !== 'function') return
  extensionStatusLoading.value = true
  try {
    extensionStatus.value = await withMinimumDuration(() => api.getExtensionStatus())
  } catch {
    // 取不到就保留上一次显示：这只是辅助信息，不值得弹错误打断用户
  } finally {
    extensionStatusLoading.value = false
  }
}

// ---------- 已配对扩展（撤销访问）----------
// 配对令牌此前只能由扩展自己解除配对，应用里没有任何入口：发现扩展不该再有权限时无处撤销
const {
  paired: pairedExtensions,
  load: loadPairedExtensions,
  revoke: revokeExtensionToken
} = useExtensionTokens()
/** 正在撤销的扩展 ID：同一时刻只允许一个撤销在途（按钮显示 loading，其余按钮置灰） */
const revokingExtensionId = ref('')

async function refreshPairedExtensions(): Promise<void> {
  // 防御：旧版 preload 没有该方法（升级后未重启时会走到这里）
  if (typeof window.electronAPI?.listPairedExtensions !== 'function') return
  // 读不到要提示：这个列表是撤销的唯一入口，静默失败会让用户以为没有已配对扩展
  if (!(await loadPairedExtensions())) message.error(t('settings.rpc.pairedListFailed'))
}

async function revokePaired(item: PairedExtension): Promise<void> {
  const name = item.extensionName || item.extensionId
  revokingExtensionId.value = item.extensionId
  try {
    // 撤销失败同样要提示：没撤成的扩展仍带着令牌继续可用
    if (await revokeExtensionToken(item.extensionId)) {
      message.success(t('settings.rpc.pairedRevokeDone', { name }))
    } else {
      message.error(t('settings.rpc.pairedRevokeFailed', { name }))
    }
  } finally {
    revokingExtensionId.value = ''
  }
}

function statusText(status: ComponentStatus): string {
  if (!status.checked) return t('settings.components.checking')
  return status.available ? t('settings.components.installed') : t('settings.components.notInstalled')
}

/** 两个组件的更新检查状态（检查中 / 有新版本 / 最新版本号） */
interface UpdateState {
  checking: boolean
  available: boolean
  latest: string
}

const updateState = reactive<Record<'ytdlp' | 'ffmpeg', UpdateState>>({
  ytdlp: { checking: false, available: false, latest: '' },
  ffmpeg: { checking: false, available: false, latest: '' }
})

async function checkUpdate(kind: 'ytdlp' | 'ffmpeg') {
  const api = window.electronAPI
  if (!api) return
  const state = updateState[kind]
  state.checking = true
  try {
    const result = await withMinimumDuration(() => (
      kind === 'ytdlp' ? api.ytdlpCheckUpdate() : api.ffmpegCheckUpdate()
    ))
    if (!result?.success) {
      state.available = false
      message.error(describeComponentFailure('settings.components.updateCheckFailed', result?.error))
      return
    }
    if (!result.updateAvailable) {
      state.available = false
      message.success(t('settings.components.upToDate'))
      return
    }
    state.available = true
    state.latest = result.latestVersion || ''
  } catch {
    message.error(t('settings.components.updateCheckFailed', { error: '' }))
  } finally {
    state.checking = false
  }
}

async function installYtdlp() {
  const result = await componentStore.installYtdlp()
  if (result.success) {
    updateState.ytdlp.available = false
    message.success(t('newTask.streamYtdlpInstallSuccess', { version: result.version || '—' }))
  } else {
    message.error(describeComponentFailure('newTask.streamYtdlpInstallFailed', result.error))
  }
}

async function installFfmpeg() {
  const result = await componentStore.installFfmpeg()
  if (result.success) {
    updateState.ffmpeg.available = false
    message.success(t('newTask.streamFfmpegInstallSuccess', { version: result.version || '—' }))
  } else {
    message.error(describeComponentFailure('newTask.streamFfmpegInstallFailed', result.error))
  }
}

/**
 * 跳转浏览器扩展商店。
 *
 * 链接与"是否已上架"的判断都在 shared/extensionStore（App 侧唯一事实来源）：
 * 未上架时按钮是置灰的，不会把用户带到 404 页面。
 */
async function openExtensionStore() {
  if (!storeUrlReady) return
  // 防御：旧版 preload 没有该方法（升级后未重启时会走到这里），此时退化为提示手动访问
  if (typeof window.electronAPI?.openExternalUrl !== 'function') {
    message.warning(t('settings.rpc.extensionOpenFailed'))
    return
  }
  const result = await window.electronAPI.openExternalUrl(EXTENSION_STORE_URL)
  if (!result?.success) message.error(t('settings.rpc.extensionOpenFailed'))
}
</script>

<style scoped>
.component-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--ds-space-16);
}

.component-info {
  flex: 1;
  min-width: 0;
}

.component-head {
  display: flex;
  align-items: center;
  gap: var(--ds-space-8);
  min-width: 0;
}

.component-name {
  flex: none;
  white-space: nowrap;
  font-size: var(--ds-text-body-size);
  font-weight: 600;
}

/* 状态标签只显示「已安装 / 未安装」，版本号在下方单独一行完整展示 */
.component-status-text {
  display: inline-block;
  white-space: nowrap;
  vertical-align: bottom;
}

.component-version {
  margin: var(--ds-space-4) 0 0;
  font-size: var(--ds-text-small-size);
  line-height: 1.5;
  color: var(--ds-text-muted);
  word-break: break-all;
}

.component-hint {
  margin: var(--ds-space-6) 0 0;
  font-size: var(--ds-text-small-size);
  line-height: 1.5;
  color: var(--ds-text-muted);
}

.component-progress {
  margin-top: var(--ds-space-8);
}

.component-actions {
  flex: none;
  padding-top: var(--ds-space-2);
}

.component-divider {
  margin: var(--ds-space-16) 0;
}

.pending-hint {
  color: var(--ds-text-muted);
  font-size: var(--ds-text-body-size);
}

/* MCP 接入信息：端点与示例配置用等宽字体，便于肉眼核对/复制 */
.mcp-code-wrap {
  position: relative;
}

.mcp-endpoint {
  display: block;
  padding: var(--ds-space-10) var(--ds-space-40) var(--ds-space-10) var(--ds-space-12);
  border-radius: var(--ds-radius-sm);
  background: var(--ds-bg-sunken);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--ds-text-small-size);
  line-height: 1.5;
  color: var(--ds-text-base);
  overflow-x: auto;
  white-space: nowrap;
}

.mcp-json {
  margin: 0;
  padding: var(--ds-space-10) var(--ds-space-40) var(--ds-space-10) var(--ds-space-12);
  border-radius: var(--ds-radius-sm);
  background: var(--ds-bg-sunken);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--ds-text-small-size);
  line-height: 1.5;
  color: var(--ds-text-base);
  overflow-x: auto;
  white-space: pre;
}

.mcp-copy-btn {
  position: absolute;
  top: 6px;
  right: 6px;
  background: var(--ds-bg-surface);
}

/* 扩展连接状态：中性信息在左，重新检测在右，整行不抢按钮视觉重量 */
.extension-status {
  display: flex;
  align-items: center;
  gap: var(--ds-space-8);
  margin: var(--ds-space-12) 0 0;
  font-size: var(--ds-text-body-size);
  line-height: 1.6;
  color: var(--ds-text-muted);
}

.extension-status-text {
  min-width: 0;
  word-break: break-word;
}

.extension-status.is-warn {
  color: var(--ds-status-warning-text);
}

.extension-status.is-ok .extension-status-text {
  color: var(--ds-status-success-text);
}

/* loading 时固定按钮高度，避免整行与后续卡片边框上下跳动 */
.extension-status-refresh {
  height: var(--ds-space-20);
  line-height: var(--ds-space-20);
}

.extension-status-refresh :deep(.n-button__content) {
  line-height: var(--ds-space-20);
}

/* 已配对扩展列表：只在有配对记录时出现；撤销是破坏性操作，做成错误色文字按钮，不抢卡片主体 */
.extension-paired {
  margin: var(--ds-space-12) 0 0;
  padding-top: var(--ds-space-12);
  font-size: var(--ds-text-body-size);
  line-height: 1.6;
  color: var(--ds-text-muted);
}

.extension-paired-title {
  display: block;
  margin-bottom: var(--ds-space-4);
}

.extension-paired-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.extension-paired-item {
  display: flex;
  align-items: center;
  gap: var(--ds-space-8);
  min-width: 0;
}

.extension-paired-name {
  flex-shrink: 0;
  color: var(--ds-text-base);
}

.extension-paired-origin {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.extension-paired-hint {
  display: block;
  margin-top: var(--ds-space-4);
  font-size: var(--ds-text-small-size);
}

/* MCP 配置：示例 / 当前配置切换 */
.mcp-config-toolbar {
  display: flex;
  align-items: center;
  gap: var(--ds-space-10);
  margin: var(--ds-space-10) 0 var(--ds-space-8);
}

.mcp-config-switch {
  flex: none;
}

.mcp-config-note {
  color: var(--ds-status-warning-text);
  font-size: var(--ds-text-small-size);
}
</style>
