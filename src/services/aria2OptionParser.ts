import type { Aria2Option } from '@/types/aria2'

/**
 * 把 aria2 `getOption` 返回的原始值归一化成 Aria2Option。
 *
 * 为什么要单独抽一个函数：RPC 返回在类型上是 unknown，原实现用
 * `as Record<string, unknown>` 再 `as Aria2Option` 连做两次断言，等于完全跳过校验。
 * 一旦某个选项不是字符串（数字、布尔、嵌套对象、null），它会被原样塞进 addUri 的参数，
 * 换来的只是一次 RPC 参数错误，报错信息只指向“重试失败”，很难定位到具体是哪个选项。
 * 这里改成逐字段读取：只保留 aria2 参数能表达的 string / string[]，其余一律丢弃。
 *
 * @param raw RPC 返回的原始值（类型未知）
 * @param omitKeys 需要丢弃的键；重试场景传 'gid'，因为 aria2 不允许在 addUri 里指定 gid
 */
export function parseAria2Options(raw: unknown, omitKeys: readonly string[] = []): Aria2Option {
  const options: Aria2Option = {}
  // null、数组、标量都不是合法的选项表，直接当作“没有可用选项”
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return options

  const omitted = new Set(omitKeys)
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (omitted.has(key)) continue
    if (typeof value === 'string') {
      options[key] = value
      continue
    }
    if (Array.isArray(value)) {
      // 数组型选项目前只有 --header 一类，混入非字符串会让 aria2 拒绝整批参数
      const items = value.filter((item): item is string => typeof item === 'string')
      if (items.length > 0) options[key] = items
      continue
    }
    // 数字/布尔在 aria2 里都按字符串表达（如 split=16、continue=true），透传其字面量
    if (typeof value === 'number' || typeof value === 'boolean') {
      options[key] = String(value)
    }
  }
  return options
}
