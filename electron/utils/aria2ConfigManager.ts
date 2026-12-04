import * as fs from 'fs'
import * as path from 'path'
import { app } from 'electron'
// 注意：主进程产物是 CJS，运行时无法解析 @/ 别名；
// 必须用相对路径引入 src/shared 下的共享常量（tsc 会将该依赖一并编译输出到 dist）
import { DEFAULT_BT_TRACKERS_CSV } from '../../src/shared/btTrackers'
import { createLogger } from './logger'
import { mainError } from './mainErrorCopy'
import { runtimeMainLocale } from './mainLocaleRuntime'

const logger = createLogger('Aria2ConfigManager')

/** aria2.conf 一行一个 key=value：值里的换行/回车等控制字符会把一条配置拆成多条，必须拒绝 */
// 控制字符类是刻意为之（拦下值里的换行/回车就是本检查的职责），关掉 no-control-regex
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/**
 * Aria2ConfigManager - 管理 Aria2 配置文件
 * 保留原始文件中的注释和空行，仅更新已修改的键值对
 */
export class Aria2ConfigManager {
  private configPath: string
  /** 原始文件行列表（保留注释、空行） */
  private rawLines: string[] = []
  /** 已解析的键值对（仅非注释行） */
  private configContent: Map<string, string> = new Map()
  /** 被注释掉的键及其在 rawLines 中的索引 */
  private commentedKeys: Map<string, number> = new Map()
  /** 是否已有待执行的合批写盘（微任务合并同一同步帧内的多次修改为一次落盘） */
  private saveQueued = false
  /**
   * 内存基线是否**不可信**（上一次加载因"文件存在但读不出来"失败）。
   *
   * 为什么需要这个标志：读取失败时 rawLines 可能为空，此时任何写盘都等于用
   * "只剩新键"的内容覆盖整份 aria2.conf——用户的 rpc-secret / dir / bt-tracker 全丢。
   * 因此读失败后一律拒绝写盘，直到某次加载真正成功。
   */
  private baselineUnreadable = false

  constructor(configPath: string) {
    this.configPath = configPath
    this.loadConfig()
  }

  /**
   * 重新加载配置文件（复用实例，替代反复 new）。
   *
   * @returns 是否拿到了可用基线。失败时**恢复调用前的内存态**——
   *          一次瞬时读失败（杀软/同步盘占用导致的 EBUSY）不该把内存里
   *          本来可用的配置也一并清掉；同时保持 baselineUnreadable=true 挡住写盘。
   */
  reload(): boolean {
    const prevLines = this.rawLines
    const prevContent = new Map(this.configContent)
    const prevCommented = new Map(this.commentedKeys)

    this.configContent.clear()
    this.commentedKeys.clear()
    this.rawLines = []

    if (this.loadConfig()) return true

    this.rawLines = prevLines
    this.configContent = prevContent
    this.commentedKeys = prevCommented
    return false
  }

  /** @returns 是否加载出可用基线（false 表示读失败；调用方据此决定是否重试/反馈） */
  private loadConfig(): boolean {
    try {
      if (fs.existsSync(this.configPath)) {
        // 统一处理 CRLF / CR，避免行尾 \r 残留在键值中
        const content = fs.readFileSync(this.configPath, 'utf-8').replace(/\r\n?/g, '\n')
        this.rawLines = content.split('\n')

        for (let i = 0; i < this.rawLines.length; i++) {
          const trimmed = this.rawLines[i].trim()
          if (!trimmed) continue

          // 解析被注释掉的键值对（如 #rpc-secret=xxx）
          if (trimmed.startsWith('#')) {
            const uncommented = trimmed.substring(1)
            const [key, ...valueParts] = uncommented.split('=')
            // 仅收集符合 aria2 选项命名格式的键，避免普通注释文本（含 = 的 URL 等）被误判
            if (key && valueParts.length > 0 && /^[a-z][a-z0-9-]*$/.test(key.trim())) {
              this.commentedKeys.set(key.trim(), i)
            }
            continue
          }

          // 解析正常的键值对
          const [key, ...valueParts] = trimmed.split('=')
          if (key && valueParts.length > 0) {
            this.configContent.set(key.trim(), valueParts.join('=').trim())
          }
        }
        this.baselineUnreadable = false
        return true
      }
      this.createDefaultConfig()
      return !this.baselineUnreadable
    } catch (error) {
      logger.error('Failed to load Aria2 config:', error)
      // 读取失败 ≠ 文件不存在：**绝不能**在这里降级为"写一份默认配置"。
      // 曾经的行为正是如此（catch 里调 createDefaultConfig → writeFileSync），
      // 一次瞬时文件锁就会把用户的整份配置覆盖掉；这里改为标记基线不可信并拒绝后续写盘。
      this.baselineUnreadable = true
      logger.warn('配置读取失败：保留内存现状并禁止写盘，等待下一次重载自愈')
      return false
    }
  }

  private createDefaultConfig() {
    const defaultDownloadDir = app.getPath('downloads').replace(/\\/g, '/')
    const defaultConfig = `# Aria2 Configuration File
dir=${defaultDownloadDir}
rpc-listen-port=6800
rpc-allow-origin-all=true
enable-rpc=true
event-poll=select
max-concurrent-downloads=5
max-connection-per-server=16
min-split-size=10M
split=16
continue=true
save-session-interval=60
log-level=warn
max-mmap-limit=0
# BT 公共 Tracker（首次生成时预填，可在应用 BT 设置页编辑/还原）
bt-tracker=${DEFAULT_BT_TRACKERS_CSV}
`
    try {
      const dir = path.dirname(this.configPath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      // 0o600：配置可能包含 rpc-secret，限制为仅当前用户可读写（Windows 上等效继承 ACL，POSIX 上生效）
      fs.writeFileSync(this.configPath, defaultConfig, { encoding: 'utf-8', mode: 0o600 })
      // 直接从默认配置字符串解析内存状态，不再调用 loadConfig()，
      // 避免与 loadConfig 的 catch 分支形成无限递归（文件系统持续失败时栈溢出）
      this.rawLines = defaultConfig.split('\n')
      this.configContent.clear()
      this.commentedKeys.clear()
      for (const line of this.rawLines) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const [key, ...valueParts] = trimmed.split('=')
        if (key && valueParts.length > 0) {
          this.configContent.set(key.trim(), valueParts.join('=').trim())
        }
      }
      // 刚刚自己写出了完整默认文件，基线是已知的
      this.baselineUnreadable = false
    } catch (error) {
      logger.error('Failed to create default config:', error)
      // 默认配置都没落盘成功：内存里没有可用基线，同样禁止后续写盘
      this.baselineUnreadable = true
    }
  }

  public getConfigValue(key: string): string | undefined {
    return this.configContent.get(key)
  }

  /** 返回配置文件路径（供外部做 mtime 增量检查等） */
  public getConfigFilePath(): string {
    return this.configPath
  }

  /**
   * 合批落盘：同一同步帧内多次 set/comment 只触发一次全文件写入。
   * 读取方（getConfigValue / getRelevantConfigs）始终读内存态，不等待落盘；
   * 由 Aria2ProcessManager 的 waitForConfigFileSync 在重启前置确保文件已写入。
   */
  private scheduleSave(): void {
    if (this.saveQueued) return
    this.saveQueued = true
    queueMicrotask(() => {
      // 期间若已被 flushSave() 同步落盘，这里不再重复写盘
      if (!this.saveQueued) return
      this.saveQueued = false
      try {
        this.saveConfig()
      } catch (error) {
        // 合批落盘是尽力而为：失败必须留痕，但不能变成未处理的 Promise 拒绝
        //（写盘失败的反馈由后续显式 flushSave() 的调用方负责）
        logger.error('合批写入 aria2 配置失败:', error)
      }
    })
  }

  /**
   * 立即落盘待写的修改（微任务合批会被进程启动等时序打断时调用）。
   * 典型场景：启动前写入 rpc-secret，若依赖微任务异步落盘，aria2 进程可能
   * 在配置写盘前 spawn 并读到不含密钥的旧文件。
   */
  public flushSave(): void {
    if (!this.saveQueued) return
    this.saveQueued = false
    this.saveConfig()
  }

  /**
   * 校验一批待写入的配置值：含换行/回车等控制字符时抛错，且任何一项都还没进内存态。
   *
   * aria2.conf 是"一行一个 key=value"的纯文本，值里只要带一个换行，写盘后就被拆成两行，
   * 后半段成为一条独立的配置（例如 on-download-complete=…），等于能向配置文件注入任意选项。
   * 键由调用方限定为 aria2 选项名，这里守住值这一侧。
   */
  private assertSafeValues(configs: Record<string, string | number>): void {
    for (const [key, value] of Object.entries(configs)) {
      if (CONTROL_CHAR_PATTERN.test(String(value))) {
        throw new Error(mainError(runtimeMainLocale(), 'engine.configWriteFailed', {
          detail: `配置项 "${key}" 的值含有换行或控制字符 (the value of "${key}" contains a newline or control character)`
        }))
      }
    }
  }

  public setConfigValue(key: string, value: string | number) {
    this.assertSafeValues({ [key]: value })
    this.configContent.set(key, String(value))
    this.scheduleSave()
  }

  public setMultipleConfigs(configs: Record<string, string | number>) {
    // 先整体校验再写入：避免一批里前几项已进内存、后一项才因非法值失败，留下"半批生效"的状态
    this.assertSafeValues(configs)
    for (const [key, value] of Object.entries(configs)) {
      this.configContent.set(key, String(value))
    }
    this.scheduleSave()
  }

  /**
   * 注释掉指定配置项（保留原行内容，仅加 # 前缀）
   * 用于禁用某个配置而不丢失其值
   */
  public commentConfigValue(key: string): void {
    this.configContent.delete(key)
    for (let i = 0; i < this.rawLines.length; i++) {
      const trimmed = this.rawLines[i].trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const [k, ...valueParts] = trimmed.split('=')
      if (k && k.trim() === key && valueParts.length > 0) {
        this.rawLines[i] = `#${trimmed}`
        break
      }
    }
    this.scheduleSave()
  }

  /**
   * 更新已存在的键值对（包括被注释的 #key=value 行），返回更新后的行列表
   */
  private buildUpdatedLines(lines: string[]): string[] {
    // 更新已存在的键值对（包括被注释的）
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (!trimmed) continue

      // 检查被注释的键值对
      if (trimmed.startsWith('#')) {
        const uncommented = trimmed.substring(1)
        const [key, ...valueParts] = uncommented.split('=')
        if (key && valueParts.length > 0) {
          const cleanKey = key.trim()
          // 如果该键现在有值且不在 commentedKeys 中被标记为需要注释
          if (this.configContent.has(cleanKey)) {
            // 取消注释并更新值
            lines[i] = `${cleanKey}=${this.configContent.get(cleanKey)}`
          }
        }
        continue
      }

      // 更新正常键值对
      const [key, ...valueParts] = trimmed.split('=')
      if (key && valueParts.length > 0) {
        const cleanKey = key.trim()
        if (this.configContent.has(cleanKey)) {
          lines[i] = `${cleanKey}=${this.configContent.get(cleanKey)}`
        }
      }
    }

    return lines
  }

  /**
   * 追加新增的键值对（原文件中不存在的），返回追加后的行列表
   */
  private appendNewKeys(lines: string[]): string[] {
    // 重新推导文件中已存在的键（含被注释的 #key=value 行），
    // 等价于更新阶段收集的已更新键集合：在文件中的键不追加，configContent 中独有的键追加
    const existingKeys = new Set<string>()
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('#')) {
        const [key, ...valueParts] = trimmed.substring(1).split('=')
        if (key && valueParts.length > 0) existingKeys.add(key.trim())
        continue
      }
      const [key, ...valueParts] = trimmed.split('=')
      if (key && valueParts.length > 0) existingKeys.add(key.trim())
    }

    const newKeys = Array.from(this.configContent.keys())
      .filter(k => !existingKeys.has(k))

    if (newKeys.length > 0) {
      // 确保文件末尾有换行
      if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
        lines.push('')
      }
      for (const key of newKeys) {
        lines.push(`${key}=${this.configContent.get(key)}`)
      }
    }

    return lines
  }

  /**
   * 将完整配置内容写入磁盘（0o600：配置可能包含 rpc-secret，限制为仅当前用户可读写）。
   *
   * 用「同目录临时文件 + rename」做原子替换：aria2 进程会在启动瞬间读取这份 conf，
   * 直接 writeFileSync 覆盖存在"文件已被截断、内容还没写完"的窗口，
   * 此时 aria2 读到的是残缺配置（Linux CI 上表现为 stderr 报
   * "Specify at least one URL." 后立刻退出）。rename 在同一文件系统内是原子的，
   * 读方要么看到旧文件、要么看到完整新文件。
   */
  private writeToDisk(output: string): void {
    const tempPath = `${this.configPath}.tmp`
    try {
      fs.writeFileSync(tempPath, output, { encoding: 'utf-8', mode: 0o600 })
      fs.renameSync(tempPath, this.configPath)
    } catch (error) {
      // 临时文件方案失败时退回直接覆盖：配置仍要落盘，不能因为"更安全"的写法反而写不进去。
      // 残留的 .tmp 一并清掉，避免下次启动被当成脏文件。
      logger.warn('原子写入 aria2 配置失败，退回直接覆盖:', error)
      try {
        fs.unlinkSync(tempPath)
      } catch {
        // 临时文件可能根本没创建成功，忽略
      }
      fs.writeFileSync(this.configPath, output, { encoding: 'utf-8', mode: 0o600 })
    }
  }

  /**
   * 保存配置：保留原始文件结构（注释、空行），仅更新已修改的键值对
   * 新增的键值对追加到文件末尾。
   * 写入失败时抛出异常，由调用方决定如何反馈（避免静默丢配置）。
   */
  private saveConfig() {
    // 基线不可信时拒绝写盘（读失败后 rawLines 可能为空，写下去就是用"只剩新键"的内容
    // 覆盖用户的整份配置）。抛错而非静默跳过：调用方（flushSave 的调用点）需要知道没写成。
    if (this.baselineUnreadable) {
      throw new Error(mainError(runtimeMainLocale(), 'engine.configBaselineUnreadable'))
    }
    // 二次护栏：空基线 + 有内容 = 加载环节一定出过问题，宁可失败也不覆盖
    if (this.rawLines.length === 0 && this.configContent.size > 0) {
      throw new Error(mainError(runtimeMainLocale(), 'engine.configBaselineEmpty'))
    }

    let lines: string[] = [...this.rawLines]

    // 更新已存在的键值对（包括被注释的）
    lines = this.buildUpdatedLines(lines)

    // 追加新增的键值对（原文件中不存在的）
    lines = this.appendNewKeys(lines)

    // 确保文件末尾有换行
    if (lines.length === 0 || lines[lines.length - 1] !== '') {
      lines.push('')
    }

    // 写盘（0o600：配置可能包含 rpc-secret，限制为仅当前用户可读写）
    this.writeToDisk(lines.join('\n'))

    // 更新 rawLines 以反映最新状态
    this.rawLines = lines
  }

  /**
   * 移除指定配置项的所有行（正常键值行 + 注释行），并从内存清除。
   * 用于清理曾被误写入、但当前 aria2c 不支持的选项残留。
   * @returns 是否实际有删除（true 表示文件已变更并重新落盘）
   */
  public removeConfigKey(key: string): boolean {
    const beforeLen = this.rawLines.length
    this.configContent.delete(key)
    this.commentedKeys.delete(key)
    this.rawLines = this.rawLines.filter(line => {
      const trimmed = line.trim()
      if (!trimmed) return true
      // 注释行 #key=...
      if (trimmed.startsWith('#')) {
        const [k, ...rest] = trimmed.substring(1).split('=')
        return !(k && k.trim() === key && rest.length > 0)
      }
      const [k, ...rest] = trimmed.split('=')
      return !(k && k.trim() === key && rest.length > 0)
    })
    if (this.rawLines.length !== beforeLen) {
      this.scheduleSave()
      return true
    }
    return false
  }

  public getRelevantConfigs() {
    return {
      dir: this.getConfigValue('dir'),
      port: this.getConfigValue('rpc-listen-port'),
      secret: this.getConfigValue('rpc-secret'),
      enableRpc: this.getConfigValue('enable-rpc'),
      rpcAllowOriginAll: this.getConfigValue('rpc-allow-origin-all'),
      rpcListenAll: this.getConfigValue('rpc-listen-all'),
      rpcSecure: this.getConfigValue('rpc-secure')
    }
  }
}
