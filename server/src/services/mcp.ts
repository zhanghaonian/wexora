/**
 * MCP 域：服务器配置管理 + 工具发现/调用。
 *
 * 对齐 alpha 的 store/catalog.py::McpServer 与 mcp/manager.py：
 *   - 配置持久化（headers/env 的值只进不出，读取时打码）；
 *   - `test` 建会话握手并缓存 server info；
 *   - `refresh` 拉取 tools/list 写回配置；
 *   - 会话按 server id 缓存，进程退出/失活时重建。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { McpSession, type McpToolInfo } from '../mcp/client.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { auditLog } from './audit.js'
import { redactValue } from '../utils/redact.js'
import { isHostAllowed } from './networkPolicy.js'

export interface McpServerRecord {
  id: string
  name: string
  transport: 'stdio' | 'http'
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
  enabled: boolean
  /**
   * 工具级 allowlist：空数组 = 允许该服务器暴露的全部工具。
   * 非空时，`collectTools` 只注册列表内的工具，`callTool` 也拒绝列表外的调用。
   */
  allowedTools: string[]
  /** 鉴权（P6-01）：none / bearer / oauth2 client credentials。 */
  auth: McpAuth
  /** unknown / ready / error */
  status: string
  tools: McpToolInfo[]
  last_error: string
  note: string
  category: string
  builtin: boolean
  created_at: number
  updated_at: number
}

export interface McpServerView extends Omit<McpServerRecord, 'headers' | 'env'> {
  headers: Record<string, string>
  env: Record<string, string>
  tool_count: number
}

export interface McpAuth {
  type: 'none' | 'bearer' | 'oauth2'
  /** bearer: credentials ref（如 GITHUB_TOKEN）。 */
  tokenRef?: string
  /** oauth2 client credentials。 */
  clientId?: string
  clientSecret?: string
  tokenUrl?: string
  scopes?: string[]
}

const SECRET_KEYS = /(key|token|secret|auth|password|pass|credential)/i

export class McpService {
  private readonly file = path.join(ensureDataDir(), 'mcp-servers.json')
  private records: McpServerRecord[] = []
  private readonly sessions = new Map<string, McpSession>()
  /** OAuth2 client credentials 的 token 缓存：serverId → {token, expiresAt}。 */
  private readonly oauthTokens = new Map<string, { token: string; expiresAt: number }>()

  constructor(
    private readonly onToolsChanged?: () => void,
    /** 凭据解析（bearer tokenRef）；index.ts 注入 CredentialsService。 */
    private readonly credentials?: { resolve(ref: string | undefined): string | undefined },
  ) {
    this.load()
  }

  /** 工具面变化后通知（重新注册 agent 工具）。 */
  private notifyToolsChanged(): void {
    this.onToolsChanged?.()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { servers?: McpServerRecord[] }
      this.records = (parsed.servers ?? []).map((record) => ({
        ...record,
        // 老配置文件没有 allowedTools：按“允许全部”迁移。
        allowedTools: Array.isArray(record.allowedTools)
          ? record.allowedTools.filter((item): item is string => typeof item === 'string')
          : [],
        auth: normalizeAuth(record.auth),
      }))
    } catch {
      this.records = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ servers: this.records }), 'mcp')
  }

  private view(record: McpServerRecord): McpServerView {
    return {
      ...record,
      headers: maskSecrets(record.headers),
      env: maskSecrets(record.env),
      tool_count: record.tools.length,
    }
  }

  list(): McpServerView[] {
    return this.records.map((record) => this.view(record))
  }

  get(id: string): McpServerView {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    return this.view(record)
  }

  create(input: {
    name: string
    transport?: string
    command?: string
    args?: string[]
    url?: string
    headers?: Record<string, string>
    env?: Record<string, string>
    note?: string
    category?: string
    enabled?: boolean
    allowedTools?: string[]
    auth?: McpAuth
  }): McpServerView {
    const name = input.name.trim()
    if (name.length === 0) throw new Error('请填写 MCP 服务器名称')
    const transport = input.transport === 'http' ? 'http' : 'stdio'
    if (transport === 'stdio' && (input.command ?? '').trim().length === 0) {
      throw new Error('stdio 传输需要填写启动命令')
    }
    if (transport === 'http' && (input.url ?? '').trim().length === 0) {
      throw new Error('http 传输需要填写 URL')
    }
    const now = Date.now() / 1000
    const record: McpServerRecord = {
      id: `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      transport,
      command: input.command ?? '',
      args: input.args ?? [],
      url: input.url ?? '',
      headers: input.headers ?? {},
      env: input.env ?? {},
      enabled: input.enabled ?? true,
      allowedTools: (input.allowedTools ?? []).filter((item) => typeof item === 'string' && item.trim().length > 0),
      auth: normalizeAuth(input.auth),
      status: 'unknown',
      tools: [],
      last_error: '',
      note: input.note ?? '',
      category: input.category ?? '',
      builtin: false,
      created_at: now,
      updated_at: now,
    }
    this.records.push(record)
    this.persist()
    auditLog.record({
      type: 'mcp.create',
      actor: 'user',
      target: record.id,
      outcome: 'ok',
      data: { name: record.name, transport: record.transport },
    })
    return this.view(record)
  }

  update(id: string, patch: Partial<Omit<McpServerRecord, 'id' | 'builtin' | 'created_at'>>): McpServerView {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const next: McpServerRecord = {
      ...record,
      ...patch,
      id: record.id,
      // 防止 patch 里传 null / undefined 把 allowlist 打坏。
      allowedTools: Array.isArray(patch.allowedTools)
        ? patch.allowedTools.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        : record.allowedTools,
      auth: patch.auth === undefined ? record.auth : normalizeAuth(patch.auth),
      updated_at: Date.now() / 1000,
    }
    // 连接参数变化即失活，需要重新测试。
    if (
      next.transport !== record.transport ||
      next.command !== record.command ||
      next.url !== record.url ||
      JSON.stringify(next.args) !== JSON.stringify(record.args) ||
      JSON.stringify(next.headers) !== JSON.stringify(record.headers) ||
      JSON.stringify(next.env) !== JSON.stringify(record.env)
    ) {
      next.status = 'unknown'
      next.last_error = ''
    }
    Object.assign(record, next)
    this.sessions.delete(id)
    this.persist()
    this.notifyToolsChanged()
    auditLog.record({
      type: 'mcp.update',
      actor: 'user',
      target: record.id,
      outcome: 'ok',
      data: { name: record.name, transport: record.transport, enabled: record.enabled },
    })
    return this.view(record)
  }

  remove(id: string): { deleted: true } {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    if (record.builtin) throw new Error('内置 MCP 服务器不可删除')
    this.records = this.records.filter((item) => item.id !== id)
    this.sessions.delete(id)
    this.persist()
    this.notifyToolsChanged()
    auditLog.record({ type: 'mcp.remove', actor: 'user', target: id, outcome: 'ok' })
    return { deleted: true }
  }

  // ------------------------------------------------------------------ 会话
  private async session(record: McpServerRecord): Promise<McpSession> {
    const cached = this.sessions.get(record.id)
    if (cached !== undefined && cached.isAlive()) return cached
    // stdio 子进程可能已退出：旧会话只会在下一次 tools/call 时失败，
    // 这里主动丢弃并重新握手，避免随机失败。
    if (cached !== undefined) {
      this.sessions.delete(record.id)
      void cached.close().catch(() => undefined)
    }
    if (record.transport === 'http') {
      let hostname = ''
      try {
        hostname = new URL(record.url).hostname
      } catch {
        throw new Error(`MCP 服务器 URL 无效：${record.url}`)
      }
      if (!isHostAllowed(hostname)) {
        throw new Error(`MCP 服务器域名不在 allowlist 内：${hostname}`)
      }
    }
    const session =
      record.transport === 'http'
        ? McpSession.forHttp(record.url, { ...record.headers, ...(await this.authHeaders(record)) })
        : McpSession.forStdio(record.command, record.args, record.env)
    // 服务端 -> 客户端请求（P6-03）：roots/list 返回工作区；sampling 暂不支持。
    // 先注册再 initialize，避免服务端在握手期间发 roots/list 时没人接。
    session.setRequestHandler(async (method) => {
      if (method === 'roots/list') {
        return { roots: [{ uri: `file://${process.cwd().replace(/\\/g, '/')}`, name: 'workspace' }] }
      }
      if (method === 'sampling/createMessage') {
        throw new Error('sampling 暂不支持：请在客户端配置模型')
      }
      throw new Error(`unsupported MCP request: ${method}`)
    })
    await session.initialize()
    this.sessions.set(record.id, session)
    return session
  }

  /** MCP resources（P6-02）。 */
  async resources(id: string): Promise<{ resources: Array<{ uri: string; name: string; mimeType?: string }> }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const session = await this.session(record)
    return { resources: await session.listResources() }
  }

  async readResource(id: string, uri: string): Promise<unknown> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const session = await this.session(record)
    return session.readResource(uri)
  }

  /** MCP prompts（P6-02）。 */
  async prompts(id: string): Promise<{ prompts: Array<{ name: string; description?: string }> }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const session = await this.session(record)
    return { prompts: await session.listPrompts() }
  }

  async getPrompt(id: string, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const session = await this.session(record)
    return session.getPrompt(name, args)
  }

  /** 健康检查（P6-04）：逐个服务器握手 / 列工具。 */
  async health(): Promise<{
    servers: Array<{ id: string; name: string; ok: boolean; latencyMs: number; tools: number; error?: string }>
  }> {
    const out: Array<{ id: string; name: string; ok: boolean; latencyMs: number; tools: number; error?: string }> = []
    for (const record of this.records) {
      if (!record.enabled) continue
      const started = Date.now()
      try {
        const session = await this.session(record)
        const tools = await session.listTools()
        record.tools = tools
        record.status = 'ready'
        record.last_error = ''
        out.push({ id: record.id, name: record.name, ok: true, latencyMs: Date.now() - started, tools: tools.length })
      } catch (error) {
        record.status = 'error'
        record.last_error = error instanceof Error ? error.message : String(error)
        this.sessions.delete(record.id)
        out.push({
          id: record.id,
          name: record.name,
          ok: false,
          latencyMs: Date.now() - started,
          tools: 0,
          error: record.last_error,
        })
      }
    }
    this.persist()
    this.notifyToolsChanged()
    return { servers: out }
  }

  /** 构造 HTTP 鉴权头（P6-01）。 */
  private async authHeaders(record: McpServerRecord): Promise<Record<string, string>> {
    if (record.auth.type === 'bearer') {
      const token = this.credentials?.resolve(record.auth.tokenRef)
      return token === undefined || token.length === 0 ? {} : { authorization: `Bearer ${token}` }
    }
    if (record.auth.type === 'oauth2') {
      const cached = this.oauthTokens.get(record.id)
      if (cached !== undefined && cached.expiresAt > Date.now()) {
        return { authorization: `Bearer ${cached.token}` }
      }
      if (record.auth.tokenUrl === undefined || record.auth.clientId === undefined) return {}
      const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: record.auth.clientId,
        client_secret: record.auth.clientSecret ?? '',
      })
      if (record.auth.scopes !== undefined && record.auth.scopes.length > 0) {
        body.set('scope', record.auth.scopes.join(' '))
      }
      const response = await fetch(record.auth.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) throw new Error(`OAuth2 token 获取失败：HTTP ${response.status}`)
      const payload = (await response.json()) as { access_token?: unknown; expires_in?: unknown }
      const token = typeof payload.access_token === 'string' ? payload.access_token : ''
      if (token.length === 0) throw new Error('OAuth2 token 响应缺少 access_token')
      const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : 3600
      this.oauthTokens.set(record.id, { token, expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000 })
      return { authorization: `Bearer ${token}` }
    }
    return {}
  }

  /** 测试连接：握手并缓存服务端信息。 */
  async test(id: string): Promise<{ ok: boolean; server: Record<string, unknown>; error?: string }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    try {
      const session = await this.session(record)
      record.status = 'ready'
      record.last_error = ''
      this.persist()
      return { ok: true, server: session.serverInfo }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      record.status = 'error'
      record.last_error = message
      this.sessions.delete(id)
      this.persist()
      return { ok: false, server: {}, error: message }
    }
  }

  /** 拉取工具清单并写回配置。 */
  async refresh(id: string): Promise<{ tools: McpToolInfo[]; count: number }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    try {
      const session = await this.session(record)
      const tools = await session.listTools()
      record.tools = tools
      record.status = 'ready'
      record.last_error = ''
      record.updated_at = Date.now() / 1000
      this.persist()
      this.notifyToolsChanged()
      return { tools, count: tools.length }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      record.status = 'error'
      record.last_error = message
      this.sessions.delete(id)
      this.persist()
      throw new Error(message)
    }
  }

  /** 调用工具（会话层用）。 */
  async callTool(id: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    if (!record.enabled) throw new Error(`MCP 服务器「${record.name}」已停用`)
    if (record.allowedTools.length > 0 && !record.allowedTools.includes(tool)) {
      throw new Error(`MCP 工具「${tool}」不在服务器「${record.name}」的允许列表内`)
    }
    if (signal?.aborted === true) throw new Error('工具已取消')
    const session = await this.session(record)
    // 瞬态错误重试一次（P6-08）：超时 / 网络 / 5xx。
    const invoke = async (): Promise<unknown> => {
      try {
        return await session.callTool(tool, args)
      } catch (error) {
        if (!isTransientMcpError(error)) throw error
        await delay(300)
        return session.callTool(tool, args)
      }
    }
    const call = invoke()
    // 取消竞态里 call 可能晚于 race 失败；先挂一个空 catch，避免 unhandled rejection。
    void call.catch(() => undefined)
    let onAbort: (() => void) | undefined
    try {
      const result =
        signal === undefined
          ? await call
          : await Promise.race([
              call,
              new Promise<never>((_, reject) => {
                onAbort = (): void => reject(new Error('工具已取消'))
                signal.addEventListener('abort', onAbort, { once: true })
              }),
            ])
      auditLog.record({
        type: 'mcp.call',
        actor: 'model',
        target: `${record.name}/${tool}`,
        outcome: 'ok',
        data: { serverId: record.id, arguments: redactValue(args) },
      })
      return result
    } catch (error) {
      auditLog.record({
        type: 'mcp.call',
        actor: 'model',
        target: `${record.name}/${tool}`,
        outcome: 'failed',
        data: { serverId: record.id, arguments: redactValue(args), error: String(error) },
      })
      throw error
    } finally {
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
    }
  }

  /** MCP 工具搜索（P3-04）：按工具名 / 描述 / 服务器名过滤。 */
  searchTools(query: string): Array<{ server: string; id: string; tool: McpToolInfo }> {
    const needle = String(query ?? '').trim().toLowerCase()
    const out: Array<{ server: string; id: string; tool: McpToolInfo }> = []
    for (const record of this.records) {
      if (!record.enabled) continue
      for (const tool of record.tools) {
        if (needle.length > 0) {
          const haystack = `${record.name} ${tool.name} ${tool.description ?? ''}`.toLowerCase()
          if (!haystack.includes(needle)) continue
        }
        out.push({ server: record.name, id: record.id, tool })
      }
    }
    return out
  }

  /** 所有已启用服务器的全部工具（agent 工具注册用）。 */
  async collectTools(): Promise<Array<{ server: string; id: string; tool: McpToolInfo }>> {    const collected: Array<{ server: string; id: string; tool: McpToolInfo }> = []
    for (const record of this.records) {
      if (!record.enabled || record.tools.length === 0) continue
      for (const tool of record.tools) {
        // 工具级 allowlist：空数组表示全部允许；非空时只注册列表内的工具。
        if (record.allowedTools.length > 0 && !record.allowedTools.includes(tool.name)) continue
        collected.push({ server: record.name, id: record.id, tool })
      }
    }
    return collected
  }

  async closeAll(): Promise<void> {
    for (const session of this.sessions.values()) await session.close()
    this.sessions.clear()
  }
}

/** MCP 瞬态错误（P6-08）：超时 / 网络 / 5xx。 */
function isTransientMcpError(error: unknown): boolean {
  const message = String(error).toLowerCase()
  return /timeout|timed out|network|econn|socket|429|502|503|504/.test(message)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeAuth(value: unknown): McpAuth {
  if (value === null || typeof value !== 'object') return { type: 'none' }
  const record = value as Record<string, unknown>
  const type = record.type === 'bearer' || record.type === 'oauth2' ? record.type : 'none'
  return {
    type,
    ...(typeof record.tokenRef === 'string' ? { tokenRef: record.tokenRef } : {}),
    ...(typeof record.clientId === 'string' ? { clientId: record.clientId } : {}),
    ...(typeof record.clientSecret === 'string' ? { clientSecret: record.clientSecret } : {}),
    ...(typeof record.tokenUrl === 'string' ? { tokenUrl: record.tokenUrl } : {}),
    ...(Array.isArray(record.scopes) ? { scopes: record.scopes.filter((item): item is string => typeof item === 'string') } : {}),
  }
}

function maskSecrets(values: Record<string, string>): Record<string, string> {  const masked: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (SECRET_KEYS.test(key) && value.length > 0) {
      masked[key] = value.length > 8 ? `${value.slice(0, 4)}****${value.slice(-4)}` : '****'
    } else {
      masked[key] = value
    }
  }
  return masked
}
