/**
 * 自定义 HTTP 工具表单纯逻辑（无 React / CSS 依赖，可在 node 环境单测）。
 */

export interface CustomToolView {
  id: string
  name: string
  description: string
  method: string
  url: string
  headers: Record<string, string>
  headerRefs?: Record<string, string>
  category?: string
  bodyTemplate: string
  inputSchema: Record<string, unknown>
  createdAt: number
}

export function parseCustomToolHeaders(text: string): { headers: Record<string, string>; invalidLines: string[] } {
  const headers: Record<string, string> = {}
  const invalidLines: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    const colon = trimmed.indexOf(':')
    if (colon <= 0) {
      invalidLines.push(trimmed.slice(0, 60))
      continue
    }
    const key = trimmed.slice(0, colon).trim()
    const value = trimmed.slice(colon + 1).trim()
    if (key.length === 0) {
      invalidLines.push(trimmed.slice(0, 60))
      continue
    }
    headers[key] = value
  }
  return { headers, invalidLines }
}

export type CustomToolDraftError = 'invalidName' | 'invalidUrl' | 'invalidHeaders' | 'invalidSchema'

export function validateCustomToolDraft(input: {
  name: string
  url: string
  headersText: string
  inputSchemaText: string
  bodyTemplate: string
}):
  | { ok: true; value: { name: string; headers: Record<string, string>; bodyTemplate?: string; inputSchema?: Record<string, unknown> } }
  | { ok: false; reason: CustomToolDraftError } {
  const name = input.name.trim()
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) return { ok: false, reason: 'invalidName' }
  try {
    const u = new URL(input.url.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'invalidUrl' }
  } catch {
    return { ok: false, reason: 'invalidUrl' }
  }
  const parsedHeaders = parseCustomToolHeaders(input.headersText)
  if (parsedHeaders.invalidLines.length > 0) return { ok: false, reason: 'invalidHeaders' }

  let inputSchema: Record<string, unknown> | undefined
  if (input.inputSchemaText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(input.inputSchemaText.trim())
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'invalidSchema' }
      inputSchema = parsed as Record<string, unknown>
    } catch {
      return { ok: false, reason: 'invalidSchema' }
    }
  }

  const bodyTemplate = input.bodyTemplate.trim()
  return {
    ok: true,
    value: {
      name,
      headers: parsedHeaders.headers,
      ...(bodyTemplate.length > 0 ? { bodyTemplate } : {}),
      ...(inputSchema === undefined ? {} : { inputSchema }),
    },
  }
}

export function parseCustomToolRunArgs(text: string): { ok: true; args: Record<string, unknown> } | { ok: false } {
  try {
    const parsed: unknown = JSON.parse(text.trim().length > 0 ? text : '{}')
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false }
    return { ok: true, args: parsed as Record<string, unknown> }
  } catch {
    return { ok: false }
  }
}

/** 按 inputSchema.properties 生成试跑示例入参，避免必填参数工具默认 `{}` 一跑就报缺参。 */
export function defaultArgsExampleForSchema(schema: Record<string, unknown> | undefined): string {
  const props = schema !== null && typeof schema === 'object' ? schema.properties : undefined
  if (props === null || typeof props !== 'object' || Array.isArray(props)) return '{}'
  const sample: Record<string, unknown> = {}
  for (const [key, def] of Object.entries(props as Record<string, unknown>)) {
    const prop = def !== null && typeof def === 'object' ? (def as Record<string, unknown>) : {}
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      sample[key] = prop.enum[0]
      continue
    }
    if (prop.default !== undefined) {
      sample[key] = prop.default
      continue
    }
    if (prop.type === 'number' || prop.type === 'integer') sample[key] = 1
    else if (prop.type === 'boolean') sample[key] = true
    else sample[key] = 'demo'
  }
  return JSON.stringify(sample, null, 2)
}
