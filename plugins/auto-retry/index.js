/**
 * Auto Retry Plugin
 *
 * 原生不支持的能力：下载失败后自动重试。
 * Aria2Desktop 只提供手动「重试」按钮；本插件监听 onDownloadError，
 * 读取失败任务的原始 URI 并重新加入队列，最多重试 3 次。
 *
 * 低7 修复：
 * 1. 只重试**可恢复**的 aria2 错误码（超时/网络/域名解析等）。旧实现不看 errorCode，
 *    磁盘满、文件已存在、校验失败、认证失败这类错误也会被反复重试，等于用自动
 *    重试把磁盘和带宽耗光；现在命中白名单才重试，其余直接放弃。
 * 2. 重试次数按 gid 记录。aria2 每次 addUri 都会生成新 gid，旧实现按任务名计数，
 *    同名任务（同一 URL 多次下载）会共享计数、提前放弃；现在把计数从失败 gid
 *    转移到 addUri 返回的新 gid 上，一条重试链只算自己的次数。
 */

const MAX_RETRIES = 3
const RETRY_DELAY_MS = 2000
/** 防止长期运行时 attempts 无界增长（正常链路会在完成/放弃时删除） */
const MAX_TRACKED_GIDS = 500

/**
 * aria2 退出码里"重试可能成功"的一类：
 * 1 未知错误、2 超时、5 速度过慢、6 网络问题、19 域名解析失败、
 * 22 HTTP 响应头异常、29 远端服务暂时无法处理。
 * 其余（9 磁盘空间不足、13 文件已存在、17 IO 错误、24 认证失败、
 * 32 校验失败等）重试不会变好，直接放弃。
 */
const RETRYABLE_ERROR_CODES = { 1: true, 2: true, 5: true, 6: true, 19: true, 22: true, 29: true }

let attempts = {}

function gidOf(task) {
  return task && task.gid ? String(task.gid) : ''
}

function errorCodeOf(task) {
  if (!task || task.errorCode === undefined || task.errorCode === null) return null
  const code = Number(task.errorCode)
  return isFinite(code) ? code : null
}

function isRetryable(task) {
  const code = errorCodeOf(task)
  // 事件里没有 errorCode 时保持旧行为（重试），但 stopped 列表里的权威值必须命中白名单
  if (code === null) return true
  return RETRYABLE_ERROR_CODES[code] === true
}

function pruneAttempts() {
  const keys = Object.keys(attempts)
  if (keys.length <= MAX_TRACKED_GIDS) return
  for (let i = 0; i < keys.length; i++) delete attempts[keys[i]]
}

function collectUris(task) {
  const uris = []
  const files = task && task.files
  if (!files || !files.length) return uris
  for (let i = 0; i < files.length; i++) {
    const fileUris = files[i].uris || []
    for (let j = 0; j < fileUris.length; j++) {
      if (fileUris[j] && fileUris[j].uri) uris.push(fileUris[j].uri)
    }
  }
  return uris
}

module.exports = {
  onActivate: function () {
    console.log('Auto Retry plugin activated (max ' + MAX_RETRIES + ' retries)')
  },

  onDownloadError: function (task) {
    const gid = gidOf(task)
    if (!gid) return
    const count = attempts[gid] || 0
    if (count >= MAX_RETRIES) {
      console.log('Auto Retry: giving up on ' + gid)
      notify.send('Auto Retry', (task.name || gid) + ' failed after ' + MAX_RETRIES + ' retries.')
      delete attempts[gid]
      return
    }
    if (!isRetryable(task)) {
      console.log('Auto Retry: skip non-retryable error ' + errorCodeOf(task) + ' for ' + gid)
      delete attempts[gid]
      return
    }

    // tellStopped 里才有 files[].uris / errorCode；错误事件本身只带 gid/name
    return aria2.getStoppedTasks().then(function (stopped) {
      let current = null
      for (let i = 0; i < stopped.length; i++) {
        if (stopped[i] && stopped[i].gid === gid) { current = stopped[i]; break }
      }
      if (!current) return
      // 用 aria2 记录的权威 errorCode 再判一次（事件里可能没有该字段）
      if (!isRetryable(current)) {
        console.log('Auto Retry: skip non-retryable error ' + errorCodeOf(current) + ' for ' + gid)
        delete attempts[gid]
        return
      }

      const uris = collectUris(current)
      if (!uris.length) {
        console.log('Auto Retry: no reusable URI for ' + gid)
        return
      }

      const next = count + 1
      attempts[gid] = next
      pruneAttempts()
      const options = {}
      if (current.dir) options.dir = current.dir
      const label = current.name || task.name || gid
      console.log('Auto Retry: retry ' + next + '/' + MAX_RETRIES + ' for ' + gid)
      notify.send('Auto Retry', 'Retrying ' + label + ' (' + next + '/' + MAX_RETRIES + ')')

      return new Promise(function (resolve) {
        setTimeout(resolve, RETRY_DELAY_MS)
      }).then(function () {
        return aria2.addUri(uris, options)
      }).then(function (newGid) {
        // 计数跟着重试链走：新 gid 下次失败时才知道自己已经重试过几次
        if (newGid) {
          attempts[String(newGid)] = next
          if (String(newGid) !== gid) delete attempts[gid]
        }
        return newGid
      })
    }).catch(function (error) {
      console.error('Auto Retry failed:', error && error.message ? error.message : String(error))
    })
  },

  onDownloadComplete: function (task) {
    const gid = gidOf(task)
    if (gid && attempts[gid]) delete attempts[gid]
  },

  onDeactivate: function () {
    attempts = {}
    console.log('Auto Retry plugin deactivated')
  }
}
