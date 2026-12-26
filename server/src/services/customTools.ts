/**
 * 自定义 HTTP 工具（P3-13，T-10 安全收口）。
 *
 * 不执行用户 JS / Python，只允许声明一个 HTTP 端点：
 *   { name, description, method, url, headers, bodyTemplate, inputSchema, category? }
 * bodyTemplate 里的 `{{args.key}}` 会在调用时替换为参数值。
 *
 * 安全约束（T-10）：
 * - 域名受 `assertToolNetworkTarget` 约束（allowlist + SSRF 私网守卫）。
 * - 敏感 header（Authorization / Token / Secret 等）值加密存进 CredentialsService，
 *   落盘 `custom-tools.json` 只保留 `$ref:<CRED_REF>`，不含明文密钥。
 * - 按 HTTP method / 显式 category 写入动态权限表（TOOL_PERMISSIONS）：
 *   GET/HEAD 默认 `network`，其余默认 `write`，`read-only` 会话会被闸门拦下。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { assertToolNetworkTarget, isHostAllowed } from './networkPolicy.js'
import {
  isBuiltinPermission,
  registerToolPermission,
  unregisterToolPermission,
  type PermissionCategory,
} from './toolPermissions.js'
import { ToolError } from './urlGuard.js'
import { validateSchemaShape, validateToolArgs } from '../tools/schema.js'
import type { ToolDefinition, ToolResult } from '../tools/registry.js'
import type { CredentialsService } from './credentials.js'

export interface CustomTool {
  id: string
  name: string
  description: string
  method: string
  url: string
  headers: Record<string, string>
  /** 敏感 header 名 → 凭据 ref（值为 `$ref:<ref>` 的冗余索引，便于展示与清理）。 */
  headerRefs?: Record<string, string>
  category?: PermissionCategory
  bodyTemplate: string
  inputSchema: Record<string, unknown>
  createdAt: number
}

const FILE = path.join(ensureDataDir(), 'custom-tools.json')
const SENSITIVE_HEADER = /authorization|api[-_]?key|token|secret|password|cookie|private[-_]?key/i
const VALID_CATEGORIES = new Set<PermissionCategory>(['read', 'write', 'exec', 'network', 'meta'])
const CRED_REF_PREFIX = '$ref:'

type RegistrySyncFn = (defs: ToolDefinition[], removedNames: string[]) => void

let credentialsService: CredentialsService | undefined
let registrySync: RegistrySyncFn | undefined

function load(): CustomTool[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { tools?: CustomTool[] }
    return Array.isArray(parsed.tools) ? parsed.tools : []
  } catch {
    return []
  }
}

let tools: CustomTool[] = load()

function methodOf(tool: Pick<CustomTool, 'method'>): string {
  return String(tool.method ?? 'POST').trim().toUpperCase()
}

function permissionFor(tool: Pick<CustomTool, 'name' | 'method' | 'category'>): { category: PermissionCategory; approval: 'never' | 'always'; reason: string } {
  const method = methodOf(tool)
  const readLike = method === 'GET' || method === 'HEAD'
  const category: PermissionCategory =
    tool.category !== undefined && VALID_CATEGORIES.has(tool.category)
      ? tool.category
      : readLike ? 'network' : 'write'
  const approval: 'never' | 'always' = category === 'read' || (category === 'network' && readLike) ? 'never' : 'always'
  return {
    category,
    approval,
    reason: `自定义 HTTP 工具（${method}，能力类别 ${category}）`,
  }
}

function registerCustomPermission(tool: Pick<CustomTool, 'name' | 'method' | 'category'>): void {
  if (isBuiltinPermission(tool.name)) return
  registerToolPermission(tool.name, permissionFor(tool))
}

function syncRegistry(removedNames: string[] = []): void {
  registrySync?.(customToolDefinitions(), removedNames)
}

function persist(): void {
  safeAtomicWriteFileSync(FILE, JSON.stringify({ tools }, null, 2), 'custom-tools')
}

/** 模块加载时先为已落盘的自定义工具登记动态权限（read-only / 审批闸门生效）。 */
for (const tool of tools) registerCustomPermission(tool)

export function setCustomToolCredentials(service: CredentialsService | undefined): void {
  credentialsService = service
  // 旧版明文敏感 header 迁移进凭据库，落盘只留 $ref。
  let migrated = false
  for (const tool of tools) {
    for (const [key, value] of Object.entries(tool.headers ?? {})) {
      if (!SENSITIVE_HEADER.test(key)) continue
      if (value.startsWith(CRED_REF_PREFIX)) {
        const ref = value.slice(CRED_REF_PREFIX.length)
        tool.headerRefs = { ...(tool.headerRefs ?? {}), [key]: ref }
        continue
      }
      if (service !== undefined && value.length > 0) {
        const ref = credentialRefFor(tool.name, key)
        service.set(ref, value)
        tool.headers[key] = `${CRED_REF_PREFIX}${ref}`
        tool.headerRefs = { ...(tool.headerRefs ?? {}), [key]: ref }
        migrated = true
      }
    }
    registerCustomPermission(tool)
  }
  if (migrated) persist()
}

/** 绑定 ToolRegistry 实时同步回调（创建 / 删除后立即生效，不必重启）。 */
export function setCustomToolRegistrySync(fn: RegistrySyncFn | undefined): void {
  registrySync = fn
  syncRegistry()
}

function credentialRefFor(toolName: string, headerKey: string): string {
  const cleanTool = toolName.toUpperCase().replace(/[^A-Z0-9]/g, '_').replace(/^_+/, '')
  const cleanKey = headerKey.toUpperCase().replace(/[^A-Z0-9]/g, '_').replace(/^_+/, '')
  return `CUSTOM_${cleanTool}_${cleanKey || 'HEADER'}`
}

export function listCustomTools(): CustomTool[] {
  return tools.map((tool) => ({
    ...tool,
    headers: { ...tool.headers },
    ...(tool.headerRefs === undefined ? {} : { headerRefs: { ...tool.headerRefs } }),
    inputSchema: { ...tool.inputSchema },
  }))
}

export function createCustomTool(input: {
  name: string
  description?: string
  method?: string
  url: string
  headers?: Record<string, string>
  bodyTemplate?: string
  inputSchema?: Record<string, unknown>
  category?: PermissionCategory
}): CustomTool {
  const name = String(input.name ?? '').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw new Error('tool name must match /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/')
  }
  if (isBuiltinPermission(name)) {
    throw new Error(`custom tool cannot reuse builtin tool name: ${name}`)
  }
  const url = String(input.url ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('url must be a valid http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('url must use http or https')
  }
  if (!isHostAllowed(parsed.hostname)) {
    throw new Error(`host not allowed: ${parsed.hostname}`)
  }
  if (input.category !== undefined && !VALID_CATEGORIES.has(input.category)) {
    throw new Error(`invalid category: ${String(input.category)}`)
  }
  if (tools.some((tool) => tool.name === name)) throw new Error(`tool already exists: ${name}`)
  const method = String(input.method ?? 'POST').toUpperCase()
  const schema = input.inputSchema ?? { type: 'object', properties: {} }
  const schemaProblem = validateSchemaShape(schema)
  if (schemaProblem !== undefined) throw new Error(`invalid inputSchema: ${schemaProblem}`)

  // 敏感 header 值转为凭据 ref，绝不明文写入 custom-tools.json。
  const storedHeaders: Record<string, string> = {}
  const headerRefs: Record<string, string> = {}
  for (const [key, rawValue] of Object.entries(input.headers ?? {})) {
    const value = String(rawValue)
    if (SENSITIVE_HEADER.test(key)) {
      if (value.startsWith(CRED_REF_PREFIX)) {
        const ref = value.slice(CRED_REF_PREFIX.length)
        storedHeaders[key] = value
        headerRefs[key] = ref
        continue
      }
      if (value.length === 0) continue
      if (credentialsService === undefined) {
        throw new Error('凭据服务未就绪，无法保存敏感请求头；请改用 $ref:REF 引用或稍后再试')
      }
      const ref = credentialRefFor(name, key)
      credentialsService.set(ref, value)
      storedHeaders[key] = `${CRED_REF_PREFIX}${ref}`
      headerRefs[key] = ref
    } else {
      storedHeaders[key] = value
    }
  }

  const tool: CustomTool = {
    id: `custom-${randomUUID()}`,
    name,
    description: String(input.description ?? `Custom HTTP tool ${name}`).trim(),
    method,
    url,
    headers: storedHeaders,
    ...(Object.keys(headerRefs).length > 0 ? { headerRefs } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
    bodyTemplate: String(input.bodyTemplate ?? '{{args}}'),
    inputSchema: schema,
    createdAt: Date.now(),
  }
  tools.push(tool)
  persist()
  registerCustomPermission(tool)
  syncRegistry()
  return { ...tool, headers: { ...tool.headers } }
}

export function removeCustomTool(id: string): boolean {
  const removed = tools.find((tool) => tool.id === id)
  if (removed === undefined) return false
  tools = tools.filter((tool) => tool.id !== id)
  unregisterToolPermission(removed.name)
  if (credentialsService !== undefined && removed.headerRefs !== undefined) {
    for (const ref of Object.values(removed.headerRefs)) {
      try {
        credentialsService.unset(ref)
      } catch {
        /* 凭据已被清理 */
      }
    }
  }
  persist()
  syncRegistry([removed.name])
  return true
}

function interpolate(value: unknown, args: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    return value.replace(/\{\{args\.([A-Za-z0-9_.-]+)\}\}/g, (match, key: string) => {
      const item = args[key]
      return item === undefined ? match : typeof item === 'string' ? item : JSON.stringify(item)
    }).replace(/\{\{args\}\}/g, JSON.stringify(args))
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, args))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = interpolate(item, args)
    }
    return out
  }
  return value
}

/** URL 模板参数插值：替换 {{args.key}} / {{args}} 并对参数值做 URL 编码，未知占位保留原样。 */
export function interpolateToolUrl(template: string, args: Record<string, unknown>): string {
  return String(template)
    .replace(/\{\{args\.([A-Za-z0-9_.-]+)\}\}/g, (match, key: string) => {
      const item = args[key]
      if (item === undefined) return match
      const raw = typeof item === 'string' ? item : JSON.stringify(item)
      return encodeURIComponent(raw)
    })
    .replace(/\{\{args\}\}/g, () => encodeURIComponent(JSON.stringify(args)))
}

/**
 * 请求体序列化：bodyTemplate 插值结果是字符串。
 * - 已是合法 JSON 文本（如 `{"q":"..."}` 或默认 `{{args}}` 展开结果）→ 原样作为 JSON 正文发送，杜绝二次编码成字符串字面量；
 * - 非 JSON 模板（如 `foo=bar` 表单串）→ 作为原始字符串正文发送，不额外加引号。
 */
export function serializeToolBody(body: unknown): string {
  if (typeof body !== 'string') return JSON.stringify(body)
  const trimmed = body.trim()
  if (trimmed.length > 0) {
    try {
      JSON.parse(trimmed)
      return trimmed
    } catch {
      /* 非 JSON 文本模板，按原始字符串发送 */
    }
  }
  return body
}

/** 调用一次自定义 HTTP 工具。 */
export async function runCustomTool(id: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = tools.find((item) => item.id === id || item.name === id)
  if (tool === undefined) return { content: `custom tool not found: ${id}`, isError: true }
  const argProblem = validateToolArgs(tool.inputSchema, args)
  if (argProblem !== undefined) {
    return { content: argProblem, isError: true, error: { code: 'INVALID_TOOL_ARGS', message: argProblem } }
  }
  const finalUrl = interpolateToolUrl(tool.url, args)
  // SSRF / 网络策略校验必须针对插值后的最终 URL：防止 hostname 占位符把请求引向私网地址。
  try {
    await assertToolNetworkTarget(finalUrl)
  } catch (error) {
    if (error instanceof ToolError) {
      return { content: error.message, isError: true, error: { code: error.code, message: error.message } }
    }
    return { content: String(error), isError: true, error: { code: 'NETWORK_BLOCKED', message: String(error) } }
  }
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(tool.headers)) {
    if (value.startsWith(CRED_REF_PREFIX)) {
      const ref = value.slice(CRED_REF_PREFIX.length)
      const secret = credentialsService?.resolve(ref) ?? process.env[ref]
      if (secret === undefined || secret.length === 0) {
        return {
          content: `自定义工具请求头「${key}」引用的凭据不存在：${ref}`,
          isError: true,
          error: { code: 'CREDENTIAL_NOT_FOUND', message: `missing credential ref: ${ref}` },
        }
      }
      headers[key] = secret
    } else {
      headers[key] = value
    }
  }
  const method = methodOf(tool)
  const body = interpolate(tool.bodyTemplate, args)
  try {
    const response = await fetch(finalUrl, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: method === 'GET' || method === 'HEAD' ? undefined : serializeToolBody(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    let output: unknown = text
    try {
      output = JSON.parse(text)
    } catch {
      /* 非 JSON 保留文本 */
    }
    return {
      output,
      content: text.slice(0, 20_000),
      ...(response.ok ? {} : { isError: true, error: { code: `HTTP_${response.status}`, message: text.slice(0, 500) } }),
    }
  } catch (error) {
    return {
      content: error instanceof Error ? error.message : String(error),
      isError: true,
      error: { code: 'CUSTOM_TOOL_FAILED', message: error instanceof Error ? error.message : String(error) },
    }
  }
}

/** 转成 ToolRegistry 可调用的定义。 */
export function customToolDefinitions(): ToolDefinition[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    group: 'custom',
    run: async (args) => runCustomTool(tool.id, args),
  }))
}
