/**
 * 工具描述按角色 / 上下文档位裁剪（X-8）。
 *
 * - `full`：原样返回（父会话默认）。
 * - `compact`：描述截到 120 字符，`inputSchema` 只保留顶层 `properties` 的 `type`
 *   与 `required`（子智能体默认，显著减少每步工具 schema 开销）。
 * - `names`：描述压成一句话、schema 只留 `type: 'object'`（上下文 critical 档兜底）。
 */

export type ToolDescribeMode = 'full' | 'compact' | 'names'

export interface DescribableTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  [key: string]: unknown
}

export function describeTool<T extends DescribableTool>(tool: T, mode: ToolDescribeMode): T {
  if (mode === 'full') return tool
  if (mode === 'names') {
    return {
      ...tool,
      description: tool.description.replace(/\s+/g, ' ').slice(0, 48),
      inputSchema: { type: 'object' },
    }
  }
  const flat = tool.description.replace(/\s+/g, ' ').trim()
  const description = flat.length <= 120 ? flat : `${flat.slice(0, 119)}…`
  const schema = tool.inputSchema ?? {}
  const properties = (schema.properties ?? {}) as Record<string, unknown>
  const compactProps: Record<string, Record<string, unknown>> = {}
  for (const [key, value] of Object.entries(properties)) {
    const propType =
      value !== null && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string'
        ? (value as { type: string }).type
        : 'string'
    compactProps[key] = { type: propType }
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : undefined
  return {
    ...tool,
    description,
    inputSchema: {
      type: 'object',
      properties: compactProps,
      ...(required !== undefined && required.length > 0 ? { required } : {}),
    },
  }
}

export function describeTools<T extends DescribableTool>(tools: readonly T[], options?: { mode?: ToolDescribeMode }): T[] {
  const mode = options?.mode ?? 'full'
  if (mode === 'full') return [...tools]
  return tools.map((tool) => describeTool(tool, mode))
}
