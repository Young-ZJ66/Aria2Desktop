import { onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { setLocale } from '@/i18n'
import { normalizeLocale } from '@/shared/locale'
import { useConnectionStore } from '@/stores/connectionStore'
import { useStatsStore } from '@/stores/statsStore'
import { useTaskStore } from '@/stores/taskStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUiStore } from '@/stores/uiStore'
import { resolveNotificationTitle, useNotificationStore } from '@/stores/notificationStore'
import { classifyAria2Error } from '@/shared/aria2Error'
import { evaluateDownloadCompletion, pickLatestCompletedTask, shouldCancelPendingShutdown } from '@/shared/downloadCompletion'
import { useDownloadHistoryStore } from '@/stores/downloadHistoryStore'
import { useStreamTaskStore } from '@/stores/streamTaskStore'
import { useTrafficMonitor } from '@/composables/useTrafficMonitor'
import { message } from '@/utils/feedback'
import { initLocalService, stopStatusCheck } from '@/composables/useAria2LocalService'
import { useAutoRefresh } from '@/composables/useAutoRefresh'
import { useClipboardMonitor } from '@/composables/useClipboardMonitor'
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts'
import { taskPersistenceService } from '@/services/taskPersistenceService'
import { stopTimeCleanupTimer, taskTimeService } from '@/services/taskTimeService'
import { streamTaskPersistence } from '@/services/streamTaskPersistenceService'
import { taskSizeSnapshotService } from '@/services/taskSizeSnapshotService'
import { taskSourceService } from '@/services/taskSourceService'
import type { useThemeManager } from '@/composables/useThemeManager'

/**
 * App 生命周期编排：统一管理 onMounted/onUnmounted 中跨领域的初始化与清理
 * （设置初始化、主题应用、更新检查、本地引擎预加载、配置热重载、自动连接），
 * 以及连接状态对自动刷新 / 流量采集 / 连接对话框的统一管理。
 * @param themeManager useThemeManager 返回值（主题监听器由本编排统一注册/销毁）
 */
export function useAppLifecycle(themeManager: ReturnType<typeof useThemeManager>) {
  const connectionStore = useConnectionStore()
  const statsStore = useStatsStore()
  const taskStore = useTaskStore()
  const settingsStore = useSettingsStore()
  const { t } = useI18n()
  const uiStore = useUiStore()
  const notificationStore = useNotificationStore()
  const downloadHistoryStore = useDownloadHistoryStore()
  const streamTaskStore = useStreamTaskStore()
  const trafficMonitor = useTrafficMonitor()
  const autoRefresh = useAutoRefresh()
  const clipboardMonitor = useClipboardMonitor()
  const keyboardShortcuts = useKeyboardShortcuts()
  const { startAutoUpdate, startSlowUpdate, stopAutoUpdate, stopAll: stopAllRefresh } = autoRefresh

  // 本会话是否已成功连接过一次：用于区分"首次连接"与"自动重连"，
  // 避免重连时把用户正在编辑的连接对话框关掉
  let hasConnectedOnce = false

  let unsubscribeConfig: (() => void) | null = null
  let unsubscribeDownloadComplete: (() => void) | null = null
  let unsubscribeDownloadError: (() => void) | null = null
  let unsubscribePendingUrl: (() => void) | null = null
  let unsubscribePendingTaskFile: (() => void) | null = null
  let unsubscribeClipboardUrl: (() => void) | null = null
  let unsubscribeTrayAction: (() => void) | null = null
  let unsubscribeEngineCrashed: (() => void) | null = null
  let unsubscribeEngineGaveUp: (() => void) | null = null
  let unsubscribeEngineStarted: (() => void) | null = null
  // "已放弃自动重启"是个持续状态，不该像普通提示那样自己消失；
  // 但只要引擎后来连上了（用户手动重启成功），这条红色提示就该退场
  let engineCrashedMessage: { destroy: () => void } | null = null
  let engineGaveUpMessage: { destroy: () => void } | null = null

  // Windows 任务栏进度条：活动任务数 > 0 时显示整体进度
  // 轮询每秒都会替换 activeTasks 数组；按整数百分比去重，避免没变化也每秒发一次 IPC。
  let lastTaskbarPercent = -2
  function updateTaskbarProgress() {
    if (!window.electronAPI?.setTaskbarProgress) return
    const tasks = taskStore.activeTasks
    let percent = -1
    if (tasks.length > 0) {
      // 计算所有活动任务的整体进度
      let totalSize = 0
      let completedSize = 0
      for (const task of tasks) {
        totalSize += parseInt(task.totalLength, 10) || 0
        completedSize += parseInt(task.completedLength, 10) || 0
      }
      percent = totalSize > 0 ? Math.round((completedSize / totalSize) * 100) : 0
    }
    if (percent === lastTaskbarPercent) return
    lastTaskbarPercent = percent
    window.electronAPI.setTaskbarProgress(percent < 0 ? -1 : percent / 100)
  }
  // 监听活动任务列表变化（引用变化时触发，每次轮询都会替换数组）
  watch(() => taskStore.activeTasks, updateTaskbarProgress)

  // 下载完成系统通知：通过主进程 Electron Notification API 发送（比 Web API 可靠）
  //
  // 标题回退顺序（D-25）：任务名 → URL / 文件名 basename → 「未知任务（gid 前 8 位）」。
  // 以前最后一级直接落到裸 gid（16 位十六进制），用户看到「下载失败 / 3f9a1c…」
  // 既认不出是哪个任务，也没法拿去搜索。解析逻辑见 stores/notificationStore.ts 的
  // resolveNotificationTitle（放 store 里是为了能被 node 环境的单测直接覆盖）。
  function getNotificationTaskName(gid: string): string {
    const task = taskStore.allTasks.find(t => t.gid === gid)
    return resolveNotificationTitle(
      {
        name: task?.bittorrent?.info?.name,
        files: task?.files,
        gid
      },
      prefix => t('notification.unknownTask', { gid: prefix })
    )
  }

  function showDownloadNotification(gid: string) {
    const task = taskStore.allTasks.find(t => t.gid === gid)
    const taskName = getNotificationTaskName(gid)
    const size = task ? Math.round(parseInt(task.totalLength || '0', 10) / 1024 / 1024) : 0
    const sizeText = size > 0 ? ` (${size} MB)` : ''

    if (window.electronAPI?.sendNotification) {
      window.electronAPI.sendNotification(t('notification.downloadComplete'), `${taskName}${sizeText}`)
    }
  }

  /**
   * 下载完成后自动解压（可选，设置里默认关闭）。
   *
   * 为什么放在渲染层触发：压缩包路径只有任务列表知道（aria2 的 files[].path），
   * 而任务列表在渲染层。主进程负责真正的解压与路径边界校验（见 services/archiveService）。
   * 规则：
   * - 只处理第一个文件，且必须是归档格式（主进程再判一次，不支持的格式静默跳过）；
   * - 格式不支持时**不打扰**用户（下载本身是成功的）；
   * - 真正失败（无 tar、权限、坏包）才提示，并说明原因。
   */
  async function autoExtractIfEnabled(gid: string): Promise<void> {
    if (!window.electronAPI?.extractArchive) return
    if (settingsStore.settings.download?.autoExtract !== true) return

    const task = taskStore.allTasks.find(t => t.gid === gid)
    const filePath = task?.files?.[0]?.path ?? ''
    if (!filePath) return

    try {
      const result = await window.electronAPI.extractArchive(filePath)
      if (result?.extracted) {
        const name = filePath.split(/[\\/]/).pop() || ''
        const skipped = result.skipped ?? 0
        // 有同名文件被跳过（未覆盖）时不能删压缩包：被跳过的那几项仍只存在于压缩包里，
        // 删了就永久丢了新内容。改为提示用户，压缩包原样保留。
        if (skipped > 0) {
          window.electronAPI.sendNotification?.(t('notification.archiveExtractedPartial', { count: skipped }), name)
          return
        }
        window.electronAPI.sendNotification?.(t('notification.archiveExtracted'), name)
        // 解压成功后可选删除原压缩包（走 delete-files 的路径白名单 → 回收站，可恢复）。
        // 删除失败不打扰：解压本身已成功，压缩包留在原地是最安全的降级。
        if (settingsStore.settings.download?.autoDeleteArchive === true && window.electronAPI.deleteFiles) {
          void window.electronAPI.deleteFiles([filePath]).catch(() => {})
        }
        return
      }
      if (result && !result.success && result.reason !== 'unsupported_format') {
        message.error(t(result.reason === 'tar_not_available' ? 'generalSettings.autoExtractUnavailable' : 'generalSettings.autoExtractFailed', {
          error: result.reason ?? t('settings.unknownError')
        }))
      }
    } catch (error) {
      console.warn('Auto extract failed:', error)
    }
  }

  /** 下载完成的统一处理：应用内记录 + 系统通知 + 可选自动解压 */
  function handleTaskDownloadComplete(gid: string): void {
    // 只有真正收到完成事件的 gid 才算“完成”；用于下载全部完成后的关机/休眠/退出判定，
    // 避免断线重连加载历史完成任务、或用户删除最后一个活动任务时被误判为下载完成。
    batchTaskGids.add(gid)
    completedBatchGids.add(gid)
    notificationStore.push({ type: 'complete', gid, name: getNotificationTaskName(gid) })
    const task = taskStore.allTasks.find(t => t.gid === gid)
    downloadHistoryStore.record(Number(task?.totalLength) || 0)
    showDownloadNotification(gid)
    void autoExtractIfEnabled(gid)
  }

  // 下载全部完成后执行配置的动作（关机/休眠/关闭应用）。
  // 判定规则在 src/shared/downloadCompletion.ts（含单测）：
  // 必须同时满足"没有活动任务、没有等待任务（含排队与暂停）、连接还在"。
  // 历史教训：旧实现只看 activeTasks 长度——用户暂停最后一个任务（任务从
  // tellActive 挪进 tellWaiting）、或断线清空列表，都会被误判成"下载完了"，
  // 3 秒后真的关机/退出。
  let hadActiveTasks = false
  let downloadCompleteActionPending = false
  // 当前批次出现过的任务 gid，以及其中真正收到完成事件的 gid。
  // 只有“本批次所有任务都确实完成”才允许触发关机/休眠/退出：断线重连、删除任务、
  // 任务失败都不会把它们加入 completedBatchGids，因此不会误触发。
  const batchTaskGids = new Set<string>()
  const completedBatchGids = new Set<string>()
  // Windows 关机带 /t 60 的系统级 60 秒宽限；期间用户若又加了新任务，替他撤销
  let shutdownArmedAt = 0
  let shutdownCancelInFlight = false
  // 撤销挂起的关机。此前先清标记再发请求、也不看失败：撤销失败时关机倒计时还在走，
  // 用户只看到"没反应"，而标记已丢、之后再也不重试。现在只有主进程确认取消成功才清标记，
  // 失败/异常时提示原因并保留标记，下一次任务数变化时会再试；请求在途期间不重复发。
  function cancelPendingShutdown(): void {
    if (shutdownCancelInFlight) return
    shutdownCancelInFlight = true
    void Promise.resolve(window.electronAPI?.systemCancelShutdown?.())
      .then((result) => {
        if (result?.success) {
          shutdownArmedAt = 0
          message.info(t('notification.shutdownCancelled'))
          return
        }
        message.error(t('generalSettings.shutdownCancelFailed', {
          error: result?.error ?? t('settings.unknownError')
        }))
      })
      .catch((error: unknown) => {
        message.error(t('generalSettings.shutdownCancelFailed', {
          error: error instanceof Error ? error.message : String(error)
        }))
      })
      .finally(() => {
        shutdownCancelInFlight = false
      })
  }
  watch(
    () =>
      [taskStore.activeTasks.length, taskStore.waitingTasks.length, connectionStore.isConnected, taskStore.completedTasks.length] as const,
    ([activeCount, waitingCount, isConnected, completedCount]) => {
      const taskCount = activeCount + waitingCount
      // 断线时列表会被 clearTasks 清空，不能把它当成“下载完成”；同时丢弃上一批状态，
      // 防止重连后持久化的完成任务数量变化触发历史误判。
      if (!isConnected) {
        hadActiveTasks = false
        downloadCompleteActionPending = false
        batchTaskGids.clear()
        completedBatchGids.clear()
        return
      }
      if (taskCount > 0) {
        hadActiveTasks = true
        downloadCompleteActionPending = false
        for (const task of [...taskStore.activeTasks, ...taskStore.waitingTasks]) {
          batchTaskGids.add(task.gid)
        }
        if (shouldCancelPendingShutdown(shutdownArmedAt, Date.now(), taskCount)) {
          cancelPendingShutdown()
        }
        return
      }
      const decision = evaluateDownloadCompletion({ hadActiveTasks, activeCount, waitingCount, isConnected, completedCount })
      if (decision !== 'fire') return
      // 双重校验：本批次每个任务都必须有完成事件，删除/失败的任务会让条件不成立
      if (batchTaskGids.size === 0) return
      for (const gid of batchTaskGids) {
        if (!completedBatchGids.has(gid)) return
      }
      hadActiveTasks = false
      batchTaskGids.clear()
      // 清之前把本批次的完成顺序记下来（Set 按插入顺序 = 收到完成事件的先后），
      // "打开最近完成的任务"靠它定位，而不是用完成列表的 [0]
      const completionOrder = [...completedBatchGids]
      completedBatchGids.clear()
      const action = settingsStore.getSetting('downloadCompleteAction') || 'none'
      if (action === 'none') return
      // 延迟 3 秒执行，给用户时间看到完成状态
      downloadCompleteActionPending = true
      setTimeout(async () => {
        if (!downloadCompleteActionPending) return
        downloadCompleteActionPending = false
        // 触发时若已经断线（列表是被清空的），不要把"断线"当"下载完成"
        if (!connectionStore.isConnected) return
        // 3 秒宽限里用户可能把完成的任务也删光了——那不是"下载完成"，是清理现场
        if (taskStore.completedTasks.length === 0) return

        // 打开最近完成任务的文件/目录：属于"下载完成工作流"的一部分。
        // 只使用 aria2 返回的文件路径，主进程还会再次校验路径必须位于下载目录内。
        if (action === 'open-folder' || action === 'open-file') {
          // 打开的是"本批次里最近完成、且还在列表中"的任务。此前直接取 completedTasks[0]：
          // 完成列表按完成时间排序，[0] 是最早完成的那个，批量下载时打开的是别的任务的文件。
          const latestTask = pickLatestCompletedTask(completionOrder, taskStore.completedTasks)
          // 本批次的任务在宽限期内都被删光了：没有东西可开，也不要去开别的批次留下的任务
          if (!latestTask) return
          const latestFile = latestTask?.files?.find(file => Boolean(file.path))
          let result: { success: boolean; error?: string } | null | undefined
          if (action === 'open-file' && latestFile?.path) {
            result = await window.electronAPI?.openFile?.(latestFile.path, latestTask?.dir)
          } else if (latestFile?.path) {
            result = await window.electronAPI?.openInExplorer?.(latestFile.path, latestTask?.dir)
          } else if (latestTask?.dir) {
            result = await window.electronAPI?.openTaskDir?.(latestTask.gid)
          }
          if (!result || result.success === false) {
            message.error(t('generalSettings.openAfterCompleteFailed', {
              error: result?.error ?? t('settings.unknownError')
            }))
          }
          return
        }

        // 关机/休眠必须检查返回值：命令失败时（如系统禁用了休眠、有策略限制）主进程会如实
        // 返回 {success:false}，此前这里把结果丢掉，用户什么也看不到，只会以为"没生效"。
        if (action === 'shutdown' || action === 'hibernate') {
          const result = action === 'shutdown'
            ? await window.electronAPI?.systemShutdown?.()
            : await window.electronAPI?.systemHibernate?.()
          if (result && !result.success) {
            message.error(t(
              action === 'shutdown' ? 'generalSettings.shutdownFailed' : 'generalSettings.hibernateFailed',
              { error: result.error ?? t('settings.unknownError') }
            ))
          } else if (action === 'shutdown' && result?.success) {
            shutdownArmedAt = Date.now()
          }
        } else if (action === 'close') {
          window.electronAPI?.close?.()
        }
      }, 3000)
    }
  )

  // 连接状态统一管理自动刷新：连接成功即启动刷新；仅在首次连接时关闭残留对话框，
  // 自动重连成功（已连过一次）不触碰对话框，避免打断用户编辑另一个配置
  watch(() => connectionStore.isConnected, (connected) => {
    if (connected) {
      // refreshInterval 可能为 undefined（设置未初始化完成），避免 setInterval(fn, undefined) 以 0ms 循环占满 CPU
      startAutoUpdate(settingsStore.getSetting('refreshInterval') || 1000)
      startSlowUpdate()
      // 连接成功后立即加载一次数据
      statsStore.loadGlobalStat()
      statsStore.loadVersion()
      // 全局配置缓存由 connectionStore.connect 连接成功后预热，设置页直接使用缓存，避免切换页面时重复请求闪烁
      taskStore.loadAllTasks()
      // 后台持续采集流量数据（不依赖状态页是否打开）；新连接从空曲线开始
      trafficMonitor.resetHistory()
      trafficMonitor.startMonitor()
      // 剪贴板下载链接检测是隐私敏感功能：仅在用户显式开启时启动
      //（渲染层 visibilitychange/focus + 主进程窗口焦点推送双重保障）
      if (settingsStore.getSetting('clipboardMonitorEnabled') === true) {
        clipboardMonitor.start()
      }
      if (window.electronAPI?.onClipboardUrlDetected) {
        unsubscribeClipboardUrl = window.electronAPI.onClipboardUrlDetected((url: string) => {
          clipboardMonitor.handleDetectedUrl(url)
        })
      }
      // 托盘菜单快捷动作（与侧边栏/快捷键走同一套 store 方法）
      if (window.electronAPI?.onTrayAction) {
        unsubscribeTrayAction = window.electronAPI.onTrayAction((action) => {
          switch (action) {
            case 'new-task':
              uiStore.openNewTask()
              break
            case 'settings':
              uiStore.openSettings()
              break
            case 'pause-all':
              // 流媒体任务不在 aria2 队列里，托盘「暂停全部」要同时覆盖两侧（D-10）
              void taskStore.pauseAllTasks()
              void streamTaskStore.pauseAllTasks()
              break
            case 'resume-all':
              void taskStore.unpauseAllTasks()
              void streamTaskStore.resumeAllTasks()
              break
            case 'speed-limit-changed':
              // 托盘侧改了限速：重载全局选项，AppFooter 的开关状态保持一致
              void statsStore.loadGlobalOptions()
              break
            case 'open-engine-settings':
              // 引擎启动失败（端口被占等）时主进程把用户送到这里改 rpc-listen-port
              uiStore.openSettings('engine')
              break
            case 'restart-engine':
              // 托盘"重启引擎"：与设置页的按钮走同一条 IPC，成功后引擎事件会清掉异常态
              void window.electronAPI?.aria2?.restart?.()
              break
          }
        })
      }
      // 注册下载完成处理（系统通知 + 可选自动解压）
      unsubscribeDownloadComplete = taskStore.onDownloadComplete(handleTaskDownloadComplete)
      // 下载失败也进入应用内通知中心（系统通知同样发一条）
      unsubscribeDownloadError = taskStore.onDownloadError((gid) => {
        const name = getNotificationTaskName(gid)
        // 引擎给的是 errorCode / 英文原话，通知里只说"下载失败"用户没法判断该改什么
        const task = taskStore.allTasks.find(t => t.gid === gid)
        const kind = classifyAria2Error(task?.errorCode)
        const detail = kind === 'unknown' ? '' : t(`taskDetail.aria2Error.${kind}`)
        notificationStore.push({ type: 'error', gid, name, detail })
        window.electronAPI?.sendNotification?.(
          t('notification.downloadFailed'),
          detail ? `${name} · ${detail}` : name
        )
      })
      if (!hasConnectedOnce) {
        hasConnectedOnce = true
        // 自动关闭对话框（处理启动时竞态导致的对话框未关闭问题）
        connectionStore.showConnectionDialog = false
      }
    } else {
      stopAllRefresh()
      trafficMonitor.stopMonitor()
      trafficMonitor.resetHistory()
      clipboardMonitor.stop()
      unsubscribeClipboardUrl?.()
      unsubscribeClipboardUrl = null
      unsubscribeDownloadComplete?.()
      unsubscribeDownloadComplete = null
      unsubscribeDownloadError?.()
      unsubscribeDownloadError = null
      unsubscribeTrayAction?.()
      unsubscribeTrayAction = null
    }
  })

  // 用户切换剪贴板监控开关后立即生效，不必等重新连接
  watch(
    () => settingsStore.settings.clipboardMonitorEnabled,
    (enabled) => {
      if (!connectionStore.isConnected) return
      if (enabled === true) clipboardMonitor.start()
      else clipboardMonitor.stop()
    }
  )

  // 启动时的后台更新检查：检查失败视为已是最新版本（不弹窗打扰）；
  // 仅在每次真实启动（onMounted，含退出后重开）时触发一次；
  // 托盘驻留期间再次打开 exe（second-instance）或托盘图标打开窗口都不触发
  async function runStartupUpdateCheck(): Promise<void> {
    if (!window.electronAPI?.checkUpdatesOnStartup) return
    // 更新弹窗已打开（用户正在查看/下载更新）时不重复检查，避免打断进行中的流程
    if (uiStore.showUpdateDialog) return
    try {
      const result = await window.electronAPI.checkUpdatesOnStartup()
      if (result?.success && result.hasUpdate) {
        uiStore.openUpdateDialog({
          version: result.version || '',
          notes: result.notes,
          state: result.alreadyDownloaded ? 'downloaded' : 'prompt',
          manualDownload: result.manualDownload
        })
      }
    } catch (error) {
      console.warn('Startup update check failed:', error)
    }
  }

  onMounted(async () => {
    // 初始化设置
    await settingsStore.initialize()

    // 同步语言设置到 i18n
    const savedLang = settingsStore.getSetting('language') as string
    const normalizedLang = normalizeLocale(savedLang)
    if (normalizedLang) {
      setLocale(normalizedLang)
    }

    // 应用主题
    themeManager.initSystemThemeListener()
    settingsStore.applyTheme()

    // 尽早通知主进程渲染进程已就绪，窗口显示不再依赖后续耗时操作（连接、更新检查）
    window.electronAPI?.notifyAppReady()

    // 注册全局键盘快捷键
    keyboardShortcuts.start()

    // 监听主进程推送的协议链接（magnet: 等），自动打开新建下载弹窗
    if (window.electronAPI?.onPendingDownloadUrl) {
      unsubscribePendingUrl = window.electronAPI.onPendingDownloadUrl((url: string) => {
        if (url && (url.startsWith('magnet:') || url.startsWith('http'))) {
          uiStore.openNewTaskWithUrl(url)
        }
      })
    }

    // 监听系统文件关联打开的种子/元链接文件，解码后复用拖拽文件的预填流程
    if (window.electronAPI?.onPendingTaskFile) {
      unsubscribePendingTaskFile = window.electronAPI.onPendingTaskFile((payload) => {
        try {
          const binary = atob(payload.data)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
          const mime = payload.kind === 'torrent' ? 'application/x-bittorrent' : 'application/metalink4+xml'
          uiStore.openNewTaskWithFile(new File([bytes], payload.name, { type: mime }))
        } catch (error) {
          console.error('Failed to decode associated task file:', error)
        }
      })
    }

    // 引擎崩溃后主进程会自动重启它，但对用户来说只是"下载卡了几秒"——
    // 这里给一句说明，免得用户以为是自己网络或者软件坏了
    if (window.electronAPI?.onEngineCrashed) {
      unsubscribeEngineCrashed = window.electronAPI.onEngineCrashed(({ retryCount }) => {
        // 崩溃循环时不要叠成一列：先收掉上一条，只保留最新的次数
        engineCrashedMessage?.destroy()
        engineCrashedMessage =
          message.warning(t('notification.engineCrashed', { count: retryCount }), { duration: 8000 }) ??
          null
      })
    }

    // 连续重启失败、已经放弃自动重启：这条不能再自动消失了，
    // 否则用户会一直等一个永远不会恢复的连接
    if (window.electronAPI?.onEngineGaveUp) {
      // 引擎后来真的起来了（手动重启成功）：那条红色提示就没意义了，收掉
      unsubscribeEngineStarted = window.electronAPI.onEngineStarted(() => {
        // 引擎真的回来了：崩溃提示与放弃提示都失去意义
        engineCrashedMessage?.destroy()
        engineCrashedMessage = null
        engineGaveUpMessage?.destroy()
        engineGaveUpMessage = null
      })
      unsubscribeEngineGaveUp = window.electronAPI.onEngineGaveUp(({ attempts }) => {
        engineGaveUpMessage?.destroy()
        engineGaveUpMessage =
          message.error(t('notification.engineGaveUp', { count: attempts }), { duration: 0 }) ?? null
      })
    }

    // 启动时后台检查更新：放在自动连接之前执行，确保真实启动（含退出后重开）时
    // 立即触发、不被后续可能耗时的连接流程阻塞（有意不 await，后台静默执行）
    runStartupUpdateCheck()

    // 后台预加载本地引擎状态（让设置页直接渲染最新状态，避免闪烁）
    initLocalService()

    // 加载多连接配置预设（在自动连接之前）
    connectionStore.loadProfiles()

    // Listen for config changes from main process (hot-reload)
    if (window.electronAPI) {
      unsubscribeConfig = window.electronAPI.onConfigChanged((data: { key: string; value: unknown }) => {
        if (data.key === 'theme') {
          // Update theme setting and apply
          settingsStore.updateSetting('theme', data.value as 'light' | 'dark' | 'auto').then(() => {
            settingsStore.applyTheme()
          })
        } else if (data.key === 'refreshInterval') {
          // 数值守卫：主进程只是把 store 里的值透传过来，缺失/非法时会得到 NaN，
          // 而 setInterval(fn, NaN) 被当作 0ms —— 那就成了每帧发 3 个 RPC 的死循环。
          const intervalMs = Number(data.value)
          const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 500 ? intervalMs : 1000
          stopAutoUpdate()
          if (connectionStore.isConnected) {
            startAutoUpdate(safeInterval)
          }
        } else if (data.key === 'engine-restart-required') {
          // 导入设置后主进程改了 aria2.conf 的端口/密钥等需要重启才生效的字段。
          // 复用已有的"部分设置需重启应用后生效"文案（src/locales 不可改），并延长停留时间：
          // 这条提示是"你的引擎参数已经变了"，用户必须看到，不能一闪而过。
          message.warning(t('settings.backup.restartHint'), { duration: 8000 })
        }
      })
    }

    // 断开连接后重置"首次连接"标记，使下次真实重连时仍可关闭残留对话框
    watch(() => connectionStore.isConnected, (connected, old) => {
      if (old && !connected) {
        hasConnectedOnce = false
      }
    })

    // 如果启用了自动连接，尝试连接（使用当前激活的配置预设）
    if (settingsStore.getSetting('autoConnect')) {
      try {
        await connectionStore.connect()
      } catch (error) {
        console.error('Auto connection failed:', error)
        connectionStore.showConnectionDialog = true
      }
    }
  })

  onUnmounted(() => {
    stopAllRefresh()
    stopStatusCheck()
    stopTimeCleanupTimer()
    keyboardShortcuts.stop()
    unsubscribeConfig?.()
    unsubscribeDownloadComplete?.()
    unsubscribeDownloadError?.()
    unsubscribeClipboardUrl?.()
    unsubscribePendingUrl?.()
    unsubscribePendingTaskFile?.()
    unsubscribeTrayAction?.()
    unsubscribeEngineCrashed?.()
    unsubscribeEngineGaveUp?.()
    unsubscribeEngineStarted?.()
    engineCrashedMessage?.destroy()
    engineCrashedMessage = null
    engineGaveUpMessage?.destroy()
    engineGaveUpMessage = null
    themeManager.disposeSystemThemeListener()
    connectionStore.disconnect()
  })

  // 主进程退出链路的刷盘入口（before-quit → WindowController.flushRendererData）。
  // Vue 的 onUnmounted 在窗口销毁时不会触发——此前挂在它上面的 flush 是死代码，
  // 所有退出路径上的合批数据都会随进程丢失；真正的刷盘时机必须由主进程给出。
  // 挂在 window 上（executeJavaScript 只能触达全局作用域）。persisted-tasks 走异步
  // IPC 需 await；task-times 是同步 localStorage，flush 即落盘。
  window.__flushPendingTaskData = async () => {
    await taskPersistenceService.flush()
    taskTimeService.flush()
    // 下面几份同样是"合批 300ms 再写"的数据，退出时不强制落盘就会丢最后一段：
    // 流媒体任务记录与任务大小快照是同步 localStorage，flush 即落盘；
    // 任务来源走异步 IPC，需要 await。
    streamTaskPersistence.flush()
    taskSizeSnapshotService.flush()
    await taskSourceService.flush()
  }
}
