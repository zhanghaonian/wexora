/**
 * 自定义 HTTP 工具（P3-13）。
 *
 * 不执行用户 JS / Python，只允许声明一个 HTTP 端点：
 *   { name, description, method, url, headers, bodyTemplate, inputSchema }
 * bodyTemplate 里的 `{{args.key}}` 会在调用时替换为参数值。
 * 域名受 networkPolicy allowlist 约束。
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { isHostAllowed } from './networkPolicy.js'
import { validateSchemaShape, validateToolArgs } from '../tools/schema.js'
import type { ToolDefinition, ToolResult } from '../tools/registry.js'

export interface CustomTool {
  id: string
  name: string
  description: string
  method: string
  url: string
  headers: Record<string, string>
  bodyTemplate: string
  inputSchema: Record<string, unknown>
  createdAt: number
}

const FILE = path.join(ensureDataDir(), 'custom-tools.json')

function load(): CustomTool[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { tools?: CustomTool[] }
    return Array.isArray(parsed.tools) ? parsed.tools : []
  } catch {
    return []
  }
}

let tools: CustomTool[] = load()

function persist(): void {
  safeAtomicWriteFileSync(FILE, JSON.stringify({ tools }, null, 2), 'custom-tools')
}

export function listCustomTools(): CustomTool[] {
  return tools.map((tool) => ({ ...tool, headers: { ...tool.headers }, inputSchema: { ...tool.inputSchema } }))
}

export function createCustomTool(input: {
  name: string
  description?: string
  method?: string
  url: string
  headers?: Record<string, string>
  bodyTemplate?: string
  inputSchema?: Record<string, unknown>
}): CustomTool {
  const name = String(input.name ?? '').trim()
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw new Error('tool name must match /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/')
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
  if (tools.some((tool) => tool.name === name)) throw new Error(`tool already exists: ${name}`)
  // P2-12：注册时校验 schema 形状，别把会在运行时炸的 schema 存下来。
  const schema = input.inputSchema ?? { type: 'object', properties: {} }
  const schemaProblem = validateSchemaShape(schema)
  if (schemaProblem !== undefined) throw new Error(`invalid inputSchema: ${schemaProblem}`)
  const tool: CustomTool = {
    id: `custom-${randomUUID()}`,
    name,
    description: String(input.description ?? `Custom HTTP tool ${name}`).trim(),
    method: String(input.method ?? 'POST').toUpperCase(),
    url,
    headers: { ...(input.headers ?? {}) },
    bodyTemplate: String(input.bodyTemplate ?? '{{args}}'),
    inputSchema: schema,
    createdAt: Date.now(),
  }
  tools.push(tool)
  persist()
  return tool
}

export function removeCustomTool(id: string): boolean {
  const before = tools.length
  tools = tools.filter((tool) => tool.id !== id)
  if (tools.length === before) return false
  persist()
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

/** 调用一次自定义 HTTP 工具。 */
export async function runCustomTool(id: string, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = tools.find((item) => item.id === id)
  if (tool === undefined) return { content: `custom tool not found: ${id}`, isError: true }
  // P2-12：调用前按 schema 校验入参，错误在发请求之前就暴露给模型。
  const argProblem = validateToolArgs(tool.inputSchema, args)
  if (argProblem !== undefined) {
    return { content: argProblem, isError: true, error: { code: 'INVALID_TOOL_ARGS', message: argProblem } }
  }
  let url: URL
  try {
    url = new URL(tool.url)
  } catch {
    return { content: `invalid url: ${tool.url}`, isError: true }
  }
  if (!isHostAllowed(url.hostname)) {
    return { content: `host not allowed: ${url.hostname}`, isError: true }
  }
  const body = interpolate(tool.bodyTemplate, args)
  try {
    const response = await fetch(url.toString(), {
      method: tool.method,
      headers: { 'content-type': 'application/json', ...tool.headers },
      body: tool.method === 'GET' || tool.method === 'HEAD' ? undefined : JSON.stringify(body),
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
