/**
 * 工具入参 / schema 校验（P2-12）。
 *
 * 只做「能明确判错」的检查：required / type / enum / 嵌套 object。
 * 不实现完整 JSON Schema（工具的 schema 多为模型手写，过度严格会误伤）。
 *
 * 从 registry.ts 抽出来，是为了让 `customTools.ts` 也能复用同一份规则：
 * 自定义 HTTP 工具注册时校验 schema 形状，调用时校验入参。
 */

export function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string'
    case 'number':
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && (type !== 'integer' || Number.isInteger(value))
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null':
      return value === null
    default:
      return true
  }
}

/** 校验入参；返回错误信息，通过则 undefined。 */
export function validateToolArgs(schema: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  if (schema.type !== undefined && schema.type !== 'object') return undefined
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : []
  for (const key of required) {
    if (!(key in args)) return `工具参数缺少必填字段「${key}」`
  }
  const properties = schema.properties
  if (properties === null || typeof properties !== 'object') return undefined
  for (const [key, rawSpec] of Object.entries(properties as Record<string, unknown>)) {
    if (!(key in args)) continue
    const spec = rawSpec !== null && typeof rawSpec === 'object' ? (rawSpec as Record<string, unknown>) : {}
    const value = args[key]
    const type = spec.type
    if (typeof type === 'string' && !matchesType(value, type)) {
      return `工具参数「${key}」应为 ${type}，实际为 ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`
    }
    if (Array.isArray(spec.enum) && spec.enum.length > 0 && !spec.enum.includes(value)) {
      return `工具参数「${key}」取值不在允许范围内：${JSON.stringify(spec.enum)}`
    }
    // 嵌套 object：递归校验，避免「外层是 object 就放过」。
    if (type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const nested = validateToolArgs(spec, value as Record<string, unknown>)
      if (nested !== undefined) return `工具参数「${key}」：${nested}`
    }
    // array + items.type：校验元素类型。
    if (type === 'array' && Array.isArray(value) && spec.items !== null && typeof spec.items === 'object') {
      const itemSpec = spec.items as Record<string, unknown>
      const itemType = itemSpec.type
      if (typeof itemType === 'string') {
        for (const [index, item] of value.entries()) {
          if (!matchesType(item, itemType)) {
            return `工具参数「${key}」第 ${index} 项应为 ${itemType}`
          }
        }
      }
    }
  }
  return undefined
}

/**
 * 校验 schema 自身是否合法（注册自定义工具时用）。
 *
 * 只挡明显会运行时炸的形状：type 不是已知值、required 不是字符串数组、
 * properties 不是对象。
 */
export function validateSchemaShape(schema: unknown): string | undefined {
  if (schema === undefined || schema === null) return undefined
  if (typeof schema !== 'object' || Array.isArray(schema)) return 'inputSchema 必须是对象'
  const record = schema as Record<string, unknown>
  const knownTypes = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'])
  if (record.type !== undefined) {
    if (typeof record.type !== 'string') return 'inputSchema.type 必须是字符串'
    if (!knownTypes.has(record.type)) return `inputSchema.type 未知：${record.type}`
  }
  if (record.required !== undefined) {
    if (!Array.isArray(record.required)) return 'inputSchema.required 必须是数组'
    for (const item of record.required) {
      if (typeof item !== 'string') return 'inputSchema.required 只能包含字符串'
    }
  }
  if (record.properties !== undefined) {
    if (record.properties === null || typeof record.properties !== 'object' || Array.isArray(record.properties)) {
      return 'inputSchema.properties 必须是对象'
    }
    for (const [key, spec] of Object.entries(record.properties as Record<string, unknown>)) {
      if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
        return `inputSchema.properties.${key} 必须是对象`
      }
      const nested = validateSchemaShape(spec)
      if (nested !== undefined) return `inputSchema.properties.${key}：${nested}`
    }
  }
  return undefined
}