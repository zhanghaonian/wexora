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

const SECRET_KEYS = /(key|token|secret|auth|password|pass|credential)/i

export class McpService {
  private readonly file = path.join(ensureDataDir(), 'mcp-servers.json')
  private records: McpServerRecord[] = []
  private readonly sessions = new Map<string, McpSession>()

  constructor(private readonly onToolsChanged?: () => void) {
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
    const session =
      record.transport === 'http'
        ? McpSession.forHttp(record.url, record.headers)
        : McpSession.forStdio(record.command, record.args, record.env)
    await session.initialize()
    this.sessions.set(record.id, session)
    return session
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
    const call = session.callTool(tool, args)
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

  /** 所有已启用服务器的全部工具（agent 工具注册用）。 */
  async collectTools(): Promise<Array<{ server: string; id: string; tool: McpToolInfo }>> {
    const collected: Array<{ server: string; id: string; tool: McpToolInfo }> = []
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

function maskSecrets(values: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {}
  for (const [key, value] of Object.entries(values)) {
    if (SECRET_KEYS.test(key) && value.length > 0) {
      masked[key] = value.length > 8 ? `${value.slice(0, 4)}****${value.slice(-4)}` : '****'
    } else {
      masked[key] = value
    }
  }
  return masked
}
