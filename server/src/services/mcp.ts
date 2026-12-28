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
import http from 'node:http'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { McpSession, DEFAULT_TIMEOUT, type McpToolInfo } from '../mcp/client.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { auditLog } from './audit.js'
import { redactValue } from '../utils/redact.js'
import { assertToolNetworkTarget } from './networkPolicy.js'
import { ToolError } from './urlGuard.js'
import { questionService } from './questions.js'
import { currentToolSession } from './toolPermissions.js'

export interface McpServerRecord {
  id: string
  name: string
  transport: 'stdio' | 'http' | 'sse'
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

export type McpAuthType = 'none' | 'bearer' | 'oauth2' | 'authorizationCode' | 'device'

export interface McpAuth {
  type: McpAuthType
  /** bearer: credentials ref（如 GITHUB_TOKEN）。 */
  tokenRef?: string
  /** oauth2 client credentials / authorizationCode / device 的 client id。 */
  clientId?: string
  clientSecret?: string
  tokenUrl?: string
  scopes?: string[]
  /** authorizationCode：授权端点。 */
  authorizationUrl?: string
  /** authorizationCode：回调地址（默认 http://127.0.0.1:<随机端口>/oauth/callback）。 */
  redirectUri?: string
  /** authorizationCode：是否启用 PKCE（默认 true）。 */
  pkce?: boolean
  /** device：设备授权端点（默认由 tokenUrl 推导）。 */
  deviceAuthorizationUrl?: string
}

/** P1-8：交互式 OAuth 的 token（含 refresh token）。 */
export interface McpOAuthToken {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  scope?: string
  tokenType?: string
}

/** P1-8：beginAuth 的返回（authorizationCode / device 两种形态）。 */
export interface McpAuthStart {
  type: 'authorizationCode' | 'device'
  authUrl?: string
  redirectUri?: string
  state?: string
  deviceCode?: string
  userCode?: string
  verificationUri?: string
  expiresIn?: number
  intervalMs?: number
  message: string
}

interface PendingAuth {
  serverId: string
  state: string
  redirectUri: string
  createdAt: number
  verifier?: string
  timer?: ReturnType<typeof setTimeout>
  resolve?: (value: { code?: string; error?: string }) => void
  reject?: (error: Error) => void
  wait: Promise<{ code?: string; error?: string }>
}

interface LoopbackServer {
  server: http.Server
  port: number
}

const SECRET_KEYS = /(key|token|secret|auth|password|pass|credential)/i

/**
 * 握手超时。
 *
 * stdio 市场条目常是 `npx` / `uvx` 这类包管理器：首次运行要现场下载依赖，
 * 30s 默认值在慢网络下必然超时（表现为「连接失败」但重试又好了）。
 * 这类命令给 120s，其余 stdio 给 60s，HTTP 给 60s。
 */
function initializeTimeout(record: McpServerRecord): number {
  if (record.transport !== 'stdio') return 60_000
  const command = record.command.trim().toLowerCase()
  if (/(^|[\\/])(npx|uvx|uv|bunx|pnpm|yarn|npm|pipx|python|python3|node)(\.cmd|\.exe)?$/u.test(command)) {
    return 120_000
  }
  return 60_000
}

export class McpService {
  private readonly file = path.join(ensureDataDir(), 'mcp-servers.json')
  private records: McpServerRecord[] = []
  private readonly sessions = new Map<string, McpSession>()
  /**
   * P1-8：OAuth token 缓存（client credentials / authorizationCode / device）。
   * 落盘到 `mcp-oauth-tokens.json`，重启后仍能刷新。
   */
  private readonly oauthTokens = new Map<string, McpOAuthToken>()
  private readonly tokenFile = path.join(ensureDataDir(), 'mcp-oauth-tokens.json')
  /** P1-8：进行中的交互式授权（state → pending）。 */
  private readonly pendingAuth = new Map<string, PendingAuth>()
  /** P1-8：loopback 回调服务器（authorizationCode 用，懒启动）。 */
  private loopback: LoopbackServer | undefined
  /** P1-8：可注入 fetch，便于离线测试。 */
  private readonly fetchImpl: typeof fetch
  /** P1-8：打开系统浏览器（默认不打开，由调用方 / UI 决定）。 */
  private readonly openBrowser: ((url: string) => void) | undefined
  /**
   * P2-10：sampling 处理器（由 index.ts 接到当前会话的模型）。
   * 签名与 MCP `sampling/createMessage` 的 params 一致，返回 MCP 的
   * `CreateMessageResult`。
   */
  private samplingHandler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined

  setSamplingHandler(handler: ((params: Record<string, unknown>) => Promise<unknown>) | undefined): void {
    this.samplingHandler = handler
  }

  constructor(
    private readonly onToolsChanged?: () => void,
    /** 凭据解析（bearer tokenRef）；index.ts 注入 CredentialsService。 */
    private readonly credentials?: { resolve(ref: string | undefined): string | undefined },
    /** P1-8：测试注入（fetch / 打开浏览器）。 */
    deps?: { fetch?: typeof fetch; openBrowser?: (url: string) => void },
  ) {
    this.fetchImpl = deps?.fetch ?? fetch
    this.openBrowser = deps?.openBrowser
    this.load()
    this.loadTokens()
    this.startWatcher()
  }

  private watcher: fs.FSWatcher | undefined
  private reloadTimer: ReturnType<typeof setTimeout> | undefined

  /** 监听配置文件：备份恢复 / 手工编辑 / 外部导入后自动热加载，不要求重启。 */
  private startWatcher(): void {
    try {
      this.watcher = fs.watch(this.file, () => {
        if (this.reloadTimer !== undefined) clearTimeout(this.reloadTimer)
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = undefined
          this.reload()
        }, 150)
        this.reloadTimer.unref?.()
      })
      this.watcher.unref?.()
    } catch {
      /* 文件不存在或平台不支持监听：启动时 load + 手动 reload 仍可用 */
    }
  }

  /** 重新读取磁盘配置；内容有变化才通知工具面刷新。 */
  reload(): McpServerView[] {
    const signature = (): string => this.records
      .map((record) => `${record.id}:${record.updated_at}:${record.tools.length}:${record.status}`)
      .join('|')
    const before = signature()
    this.load()
    if (before !== signature()) {
      for (const [id, session] of this.sessions) {
        if (!this.records.some((record) => record.id === id)) {
          this.sessions.delete(id)
          void session.close().catch(() => undefined)
        }
      }
      this.notifyToolsChanged()
    }
    return this.list()
  }

  /** 启动后后台探测：把上次握手失败 / 工具清单为空的已启用服务器自动连上。 */
  probeUninitialized(): void {
    const queue = this.records.filter((record) => record.enabled && record.tools.length === 0 && record.status !== 'ready')
    if (queue.length === 0) return
    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        const record = queue.shift()
        if (record === undefined) break
        try {
          await this.test(record.id)
        } catch {
          /* test 已把错误写回 last_error，继续探测下一台 */
        }
      }
    }
    void Promise.all([worker(), worker()])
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
    const transport = input.transport === 'http' ? 'http' : input.transport === 'sse' ? 'sse' : 'stdio'
    if (transport === 'stdio' && (input.command ?? '').trim().length === 0) {
      throw new Error('stdio 传输需要填写启动命令')
    }
    if ((transport === 'http' || transport === 'sse') && (input.url ?? '').trim().length === 0) {
      throw new Error(`${transport} 传输需要填写 URL`)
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
    this.notifyToolsChanged()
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
      // 读取时 headers/env 里的密钥会被打码（maskSecrets）。客户端把打码后的
      // 值原样回传时不能覆盖真实值 —— 否则「编辑名称」这类操作会顺带清空
      // token / 密钥。这里把「等于打码结果」的条目还原成原值。
      headers: patch.headers === undefined ? record.headers : restoreMasked(record.headers, patch.headers),
      env: patch.env === undefined ? record.env : restoreMasked(record.env, patch.env),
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
    if (record.transport === 'http' || record.transport === 'sse') {
      try {
        await assertToolNetworkTarget(record.url, { allowPrivate: true, ...(currentToolSession() === undefined ? {} : { sessionId: currentToolSession() }) })
      } catch (error) {
        const err = new Error(`MCP 服务器网络策略拒绝：${error instanceof Error ? error.message : String(error)}`) as Error & { code?: string }
        if (error instanceof ToolError) err.code = error.code
        throw err
      }
    }
    const session =
      record.transport === 'sse'
        ? McpSession.forSse(record.url, { ...record.headers, ...(await this.authHeaders(record)) })
        : record.transport === 'http'
          ? McpSession.forHttp(record.url, { ...record.headers, ...(await this.authHeaders(record)) })
          : McpSession.forStdio(record.command, record.args, record.env)
    // 服务端 -> 客户端请求（P6-03）：roots/list 返回工作区；sampling 暂不支持。
    // 先注册再 initialize，避免服务端在握手期间发 roots/list 时没人接。
    session.setRequestHandler(async (method, params) => {
      if (method === 'roots/list') {
        return { roots: [{ uri: `file://${process.cwd().replace(/\\/g, '/')}`, name: 'workspace' }] }
      }
      // P2-10：sampling —— MCP 服务器借用客户端的模型能力。
      if (method === 'sampling/createMessage') {
        const handler = this.samplingHandler
        if (handler === undefined) throw new Error('sampling 未配置：当前会话没有可用模型')
        return await handler(params)
      }
      // P2-9：elicitation —— MCP 服务器向用户要输入，转成 Wexora 的问答帧。
      if (method === 'elicitation/create') {
        return await this.elicit(params)
      }
      throw new Error(`unsupported MCP request: ${method}`)
    })
    // 服务端通知（P6-09）：tools/list_changed 立即重拉工具面；resources /
    // prompts 变化只记审计，等下次读取时自然拿到新值。
    session.setNotificationHandler((method) => {
      if (method === 'notifications/tools/list_changed') {
        void this.refresh(record.id).catch(() => undefined)
      } else if (method === 'notifications/resources/list_changed' || method === 'notifications/prompts/list_changed') {
        auditLog.record({
          type: 'mcp.notification',
          actor: 'server',
          target: record.id,
          outcome: 'ok',
          data: { method },
        })
      }
    })
    await session.initialize(initializeTimeout(record))
    this.sessions.set(record.id, session)
    return session
  }

  /**
   * P2-9：MCP elicitation —— 服务器向用户要输入。
   *
   * 转成 Wexora 自己的问答帧（`ask_user_question` 同一套 UI），所以插件 /
   * MCP 服务器不需要知道前端长什么样。schema 里的 enum 映射成选项。
   */
  private async elicit(params: Record<string, unknown>): Promise<unknown> {
    const message = typeof params.message === 'string' ? params.message : 'MCP 服务器请求输入'
    const schema = (params.requestedSchema ?? {}) as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
    const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === 'string') : []
    const sessionId = currentToolSession()
    if (sessionId === undefined) throw new Error('elicitation 需要所属会话')
    const questions = Object.entries(properties).map(([key, spec]) => {
      const enumValues = Array.isArray(spec.enum) ? spec.enum.filter((item): item is string => typeof item === 'string') : []
      return {
        id: key,
        question: `${message}\n\n${key}${required.includes(key) ? '（必填）' : ''}`,
        ...(enumValues.length === 0 ? {} : { options: enumValues.map((value) => ({ id: value, label: value })) }),
      }
    })
    if (questions.length === 0) {
      return { action: 'decline', content: null }
    }
    try {
      const answer = await questionService.ask(sessionId, questions, { timeoutMs: 10 * 60_000 })
      const content: Record<string, unknown> = {}
      for (const item of answer.answers ?? []) {
        // 单选取第一个；用户自己输入的文本优先。
        content[item.id] = item.custom ?? item.selected[0] ?? ''
      }
      return { action: 'accept', content }
    } catch (error) {
      return {
        action: 'decline',
        content: null,
        ...(error instanceof Error ? { message: error.message } : {}),
      }
    }
  }

  /** MCP resources（P6-02）。 */
  async resources(id: string): Promise<{ resources: Array<{ uri: string; name: string; mimeType?: string }> }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const session = await this.session(record)
    return { resources: await session.listResources() }
  }

  /** MCP resource templates（P6-02）：`resources/templates/list`。 */
  async resourceTemplates(
    id: string,
  ): Promise<{ templates: Array<{ uriTemplate: string; name: string; description?: string }> }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    const session = await this.session(record)
    return { templates: await session.listResourceTemplates() }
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

  /** 健康检查（P6-04）：逐个服务器握手 / 列工具（并发，避免串行等待）。 */
  // ---------------------------------------------------------------- P1-8 OAuth

  /**
   * 开始交互式授权。
   *
   * - `authorizationCode`：起 loopback 回调服务器 + PKCE，返回授权 URL；
   * - `device`：请求 device authorization，返回 user_code / verification_uri。
   *
   * 两种模式都只负责「发起」；token 交换 / 轮询由 `completeAuth` 完成。
   */
  async beginAuth(id: string): Promise<McpAuthStart> {
    const record = this.requireRecord(id)
    const auth = record.auth
    if (auth.type === 'authorizationCode') {
      if (auth.authorizationUrl === undefined || auth.authorizationUrl.trim().length === 0) {
        throw new Error('authorizationCode 需要 authorizationUrl')
      }
      if (auth.tokenUrl === undefined || auth.clientId === undefined) {
        throw new Error('authorizationCode 需要 tokenUrl 与 clientId')
      }
      const loopback = await this.ensureLoopback()
      const redirectUri = auth.redirectUri ?? loopback.redirectUri
      const state = randomBytes(24).toString('base64url')
      const verifier = auth.pkce === false ? undefined : randomBytes(32).toString('base64url')
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: auth.clientId,
        redirect_uri: redirectUri,
        state,
      })
      if (verifier !== undefined) {
        params.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
        params.set('code_challenge_method', 'S256')
      }
      if (auth.scopes !== undefined && auth.scopes.length > 0) params.set('scope', auth.scopes.join(' '))
      const separator = auth.authorizationUrl.includes('?') ? '&' : '?'
      const authUrl = `${auth.authorizationUrl}${separator}${params.toString()}`
      const pending: PendingAuth = {
        serverId: id,
        state,
        redirectUri,
        createdAt: Date.now(),
        ...(verifier === undefined ? {} : { verifier }),
        wait: Promise.resolve({}),
      }
      pending.wait = new Promise<{ code?: string; error?: string }>((resolve, reject) => {
        pending.resolve = resolve
        pending.reject = reject
      })
      pending.timer = setTimeout(() => {
        this.pendingAuth.delete(state)
        pending.reject?.(new Error('OAuth 授权超时（5 分钟）'))
      }, 5 * 60_000)
      this.pendingAuth.set(state, pending)
      // 调用方可能永远不 completeAuth：避免超时 rejection 变成 unhandled。
      void pending.wait.catch(() => undefined)
      this.openBrowser?.(authUrl)
      return {
        type: 'authorizationCode',
        authUrl,
        redirectUri,
        state,
        message: '请在浏览器中完成授权；回调到达后调用 mcp.completeAuth 完成 token 交换。',
      }
    }
    if (auth.type === 'device') {
      const deviceUrl = auth.deviceAuthorizationUrl ?? deriveDeviceAuthorizationUrl(auth.tokenUrl)
      if (deviceUrl === undefined) throw new Error('device 需要 deviceAuthorizationUrl 或 tokenUrl')
      if (auth.clientId === undefined) throw new Error('device 需要 clientId')
      const body = new URLSearchParams({ client_id: auth.clientId })
      if (auth.scopes !== undefined && auth.scopes.length > 0) body.set('scope', auth.scopes.join(' '))
      if (auth.clientSecret !== undefined && auth.clientSecret.length > 0) {
        body.set('client_secret', auth.clientSecret)
      }
      const result = await this.tokenRequest(deviceUrl, body)
      if (!result.ok) throw new Error(`设备授权请求失败：${result.message}`)
      const deviceCode = asString(result.payload.device_code)
      const userCode = asString(result.payload.user_code)
      const verificationUri = asString(result.payload.verification_uri) ?? asString(result.payload.verification_url)
      if (deviceCode === undefined || userCode === undefined || verificationUri === undefined) {
        throw new Error('设备授权响应缺少 device_code / user_code / verification_uri')
      }
      const intervalMs = Math.max(1, asNumber(result.payload.interval) ?? 5) * 1000
      const expiresIn = asNumber(result.payload.expires_in) ?? 900
      const complete = asString(result.payload.verification_uri_complete)
      this.openBrowser?.(complete ?? `${verificationUri}?user_code=${encodeURIComponent(userCode)}`)
      return {
        type: 'device',
        deviceCode,
        userCode,
        verificationUri: complete ?? verificationUri,
        expiresIn,
        intervalMs,
        message: `请在浏览器打开 ${verificationUri} 并输入代码 ${userCode}，然后调用 mcp.completeAuth。`,
      }
    }
    throw new Error(`MCP 服务器「${record.name}」的认证方式不是交互式 OAuth：${record.auth.type}`)
  }

  /** 完成授权：authorizationCode 交换 code；device 轮询 token 端点。 */
  async completeAuth(
    id: string,
    input: { code?: string; state?: string; deviceCode?: string; intervalMs?: number; expiresIn?: number },
  ): Promise<{ ok: boolean; scope?: string; expiresAt?: number }> {
    const record = this.requireRecord(id)
    if (input.deviceCode !== undefined) {
      const intervalMs = Math.max(1_000, input.intervalMs ?? 5_000)
      const deadline = Date.now() + Math.max(30, input.expiresIn ?? 900) * 1000
      let wait = intervalMs
      while (Date.now() < deadline) {
        await delay(wait)
        const body = new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: input.deviceCode,
          client_id: record.auth.clientId ?? '',
        })
        if (record.auth.clientSecret !== undefined) body.set('client_secret', record.auth.clientSecret)
        const result = await this.tokenRequest(record.auth.tokenUrl ?? '', body)
        const error = asString(result.payload.error)
        if (result.ok) {
          const token = this.storeToken(record, result.payload, 'device')
          return {
            ok: true,
            ...(token.scope === undefined ? {} : { scope: token.scope }),
            ...(token.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
          }
        }
        if (error === 'authorization_pending') continue
        if (error === 'slow_down') {
          wait += 5_000
          continue
        }
        throw new Error(`设备授权失败：${error ?? result.message}`)
      }
      throw new Error('设备授权超时：请重新调用 mcp.beginAuth')
    }
    const pending =
      (input.state === undefined ? undefined : this.pendingAuth.get(input.state)) ??
      [...this.pendingAuth.values()].find((item) => item.serverId === id)
    if (pending === undefined) throw new Error('没有进行中的 OAuth 授权：请先调用 mcp.beginAuth')
    const result = await pending.wait
    this.pendingAuth.delete(pending.state)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (result.error !== undefined) throw new Error(`OAuth 授权失败：${result.error}`)
    if (result.code === undefined) throw new Error('OAuth 回调缺少 code')
    const token = await this.exchangeCode(record, result.code, pending)
    return { ok: true, ...(token.scope === undefined ? {} : { scope: token.scope }) }
  }

  /** 当前授权状态（UI 用）。 */
  authStatus(id: string): {
    type: McpAuthType
    authorized: boolean
    expiresAt?: number
    scope?: string
    canRefresh: boolean
  } {
    const record = this.requireRecord(id)
    const token = this.oauthTokens.get(id)
    const authorized = token !== undefined && (token.expiresAt === undefined || token.expiresAt > Date.now())
    return {
      type: record.auth.type,
      authorized,
      ...(token?.expiresAt === undefined ? {} : { expiresAt: token.expiresAt }),
      ...(token?.scope === undefined ? {} : { scope: token.scope }),
      canRefresh: token?.refreshToken !== undefined,
    }
  }

  /** 撤销授权（删除 access / refresh token）。 */
  revokeAuth(id: string): { revoked: boolean } {
    const record = this.requireRecord(id)
    this.oauthTokens.delete(id)
    this.persistTokens()
    auditLog.record({
      type: 'mcp.auth',
      actor: 'user',
      target: record.id,
      outcome: 'ok',
      data: { action: 'revoke' },
    })
    return { revoked: true }
  }

  private requireRecord(id: string): McpServerRecord {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    return record
  }

  private async ensureLoopback(): Promise<{ port: number; redirectUri: string }> {
    if (this.loopback !== undefined) {
      return {
        port: this.loopback.port,
        redirectUri: `http://127.0.0.1:${this.loopback.port}/oauth/callback`,
      }
    }
    const server = http.createServer((request, response) => {
      void this.handleLoopback(request, response)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    this.loopback = { server, port }
    return { port, redirectUri: `http://127.0.0.1:${port}/oauth/callback` }
  }

  private async handleLoopback(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/oauth/callback') {
      response.statusCode = 404
      response.end('not found')
      return
    }
    const state = url.searchParams.get('state') ?? ''
    const pending = this.pendingAuth.get(state)
    if (pending === undefined) {
      response.statusCode = 400
      response.end('unknown state')
      return
    }
    // 不在这里删除：completeAuth 还要按 state 找到 verifier 并交换 code。
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    pending.resolve?.({
      ...(code === null ? {} : { code }),
      ...(error === null ? {} : { error }),
    })
    response.statusCode = 200
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end('<h3>授权完成，可以关闭此页面。</h3>')
  }

  private async exchangeCode(
    record: McpServerRecord,
    code: string,
    pending: PendingAuth,
  ): Promise<McpOAuthToken> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: record.auth.clientId ?? '',
      redirect_uri: pending.redirectUri,
    })
    if (record.auth.clientSecret !== undefined && record.auth.clientSecret.length > 0) {
      body.set('client_secret', record.auth.clientSecret)
    }
    if (pending.verifier !== undefined) body.set('code_verifier', pending.verifier)
    const result = await this.tokenRequest(record.auth.tokenUrl ?? '', body)
    if (!result.ok) throw new Error(`OAuth code 交换失败：${result.message}`)
    return this.storeToken(record, result.payload, 'authorization_code')
  }

  private async tokenRequest(
    url: string,
    body: URLSearchParams,
  ): Promise<{ ok: boolean; status: number; payload: Record<string, unknown>; message: string }> {
    if (url.trim().length === 0) throw new Error('OAuth tokenUrl 未配置')
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let payload: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>
      }
    } catch {
      /* 非 JSON 响应 */
    }
    const detail = asString(payload.error_description) ?? asString(payload.error) ?? text.slice(0, 200)
    return {
      ok: response.ok,
      status: response.status,
      payload,
      message: response.ok ? 'ok' : `HTTP ${response.status}${detail.length > 0 ? ` ${detail}` : ''}`,
    }
  }

  private storeToken(record: McpServerRecord, payload: Record<string, unknown>, grant: string): McpOAuthToken {
    const accessToken = asString(payload.access_token)
    if (accessToken === undefined || accessToken.length === 0) {
      throw new Error('OAuth token 响应缺少 access_token')
    }
    const expiresIn = asNumber(payload.expires_in) ?? 3600
    const refreshToken = asString(payload.refresh_token)
    const scope = asString(payload.scope)
    const tokenType = asString(payload.token_type)
    const token: McpOAuthToken = {
      accessToken,
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
      ...(refreshToken === undefined ? {} : { refreshToken }),
      ...(scope === undefined ? {} : { scope }),
      ...(tokenType === undefined ? {} : { tokenType }),
    }
    this.oauthTokens.set(record.id, token)
    this.persistTokens()
    auditLog.record({
      type: 'mcp.auth',
      actor: 'user',
      target: record.id,
      outcome: 'ok',
      data: { grant },
    })
    return token
  }

  private async ensureOAuthToken(record: McpServerRecord): Promise<McpOAuthToken> {
    const cached = this.oauthTokens.get(record.id)
    if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > Date.now())) {
      return cached
    }
    if (cached?.refreshToken !== undefined && record.auth.tokenUrl !== undefined) {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: cached.refreshToken,
        client_id: record.auth.clientId ?? '',
      })
      if (record.auth.clientSecret !== undefined) body.set('client_secret', record.auth.clientSecret)
      const result = await this.tokenRequest(record.auth.tokenUrl, body)
      if (result.ok) return this.storeToken(record, result.payload, 'refresh_token')
    }
    throw new Error(`MCP 服务器「${record.name}」需要交互式授权：请先调用 mcp.beginAuth(${record.id})`)
  }

  private loadTokens(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8')) as {
        tokens?: Record<string, McpOAuthToken>
      }
      for (const [id, token] of Object.entries(parsed.tokens ?? {})) {
        if (typeof token?.accessToken === 'string' && token.accessToken.length > 0) {
          this.oauthTokens.set(id, token)
        }
      }
    } catch {
      /* 无 token 文件 */
    }
  }

  private persistTokens(): void {
    safeAtomicWriteFileSync(
      this.tokenFile,
      JSON.stringify({ tokens: Object.fromEntries(this.oauthTokens) }),
      'mcp-oauth',
    )
  }
  async health(): Promise<{
    servers: Array<{
      id: string
      name: string
      ok: boolean
      latencyMs: number
      tools: number
      error?: string
      /** P1-8：失败后经一次自动重启恢复。 */
      restarted?: boolean
    }>
  }> {
    const enabled = this.records.filter((record) => record.enabled)
    const servers = await Promise.all(
      enabled.map(async (record) => {
        const started = Date.now()
        try {
          const session = await this.session(record)
          const tools = await session.listTools(initializeTimeout(record))
          record.tools = tools
          record.status = 'ready'
          record.last_error = ''
          return { id: record.id, name: record.name, ok: true, latencyMs: Date.now() - started, tools: tools.length }
        } catch (error) {
          // P1-8：stdio 进程崩溃 / HTTP 连接被回收时自动重启一次。
          this.sessions.delete(record.id)
          await delay(300)
          try {
            const session = await this.session(record)
            const tools = await session.listTools(initializeTimeout(record))
            record.tools = tools
            record.status = 'ready'
            record.last_error = ''
            return {
              id: record.id,
              name: record.name,
              ok: true,
              latencyMs: Date.now() - started,
              tools: tools.length,
              restarted: true,
            }
          } catch (retryError) {
            record.status = 'error'
            record.last_error = retryError instanceof Error ? retryError.message : String(retryError)
            this.sessions.delete(record.id)
            return {
              id: record.id,
              name: record.name,
              ok: false,
              latencyMs: Date.now() - started,
              tools: 0,
              error: record.last_error,
            }
          }
        }
      }),
    )
    this.persist()
    this.notifyToolsChanged()
    return { servers }
  }

  /** 构造 HTTP 鉴权头（P6-01 / P1-8）。 */
  private async authHeaders(record: McpServerRecord): Promise<Record<string, string>> {
    if (record.auth.type === 'bearer') {
      const token = this.credentials?.resolve(record.auth.tokenRef)
      return token === undefined || token.length === 0 ? {} : { authorization: `Bearer ${token}` }
    }
    if (record.auth.type === 'oauth2') {
      const cached = this.oauthTokens.get(record.id)
      if (cached !== undefined && (cached.expiresAt === undefined || cached.expiresAt > Date.now())) {
        return { authorization: `Bearer ${cached.accessToken}` }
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
      const result = await this.tokenRequest(record.auth.tokenUrl, body)
      if (!result.ok) throw new Error(`OAuth2 token 获取失败：${result.message}`)
      const token = this.storeToken(record, result.payload, 'client_credentials')
      return { authorization: `Bearer ${token.accessToken}` }
    }
    // P1-8：authorizationCode / device —— 过期自动用 refresh_token 续期。
    if (record.auth.type === 'authorizationCode' || record.auth.type === 'device') {
      const token = await this.ensureOAuthToken(record)
      return { authorization: `Bearer ${token.accessToken}` }
    }
    return {}
  }

  /** 测试连接：握手并缓存服务端信息。 */
  async test(id: string): Promise<{ ok: boolean; server: Record<string, unknown>; error?: string }> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`MCP 服务器「${id}」不存在`)
    try {
      const session = await this.session(record)
      // 握手成功只说明服务器活着；工具面必须在这里一起拉取并写回，
      // 否则「连接」后 tools 仍是空数组，collectTools 会跳过它，
      // agent 永远看不到这个 MCP 的任何工具（市场连接后的典型故障）。
      const tools = await session.listTools(initializeTimeout(record))
      record.tools = tools
      record.status = 'ready'
      record.last_error = ''
      record.updated_at = Date.now() / 1000
      this.persist()
      this.notifyToolsChanged()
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
      const tools = await session.listTools(initializeTimeout(record))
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

  /** 调用工具（会话层用）。`timeout` 缺省 30s，可按工具调大。 */
  async callTool(
    id: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    timeout = DEFAULT_TIMEOUT,
  ): Promise<unknown> {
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
        return await session.callTool(tool, args, timeout)
      } catch (error) {
        // OAuth2 token 过期：清缓存 + 重建会话，重试一次。
        if (isUnauthorizedMcpError(error) && record.auth.type === 'oauth2') {
          this.oauthTokens.delete(record.id)
          this.sessions.delete(record.id)
          const fresh = await this.session(record)
          return fresh.callTool(tool, args, timeout)
        }
        if (!isTransientMcpError(error)) throw error
        await delay(300)
        return session.callTool(tool, args, timeout)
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
    if (this.loopback !== undefined) {
      await new Promise<void>((resolve) => this.loopback!.server.close(() => resolve()))
      this.loopback = undefined
    }
  }
}

/** MCP 瞬态错误（P6-08）：超时 / 网络 / 5xx。 */
function isTransientMcpError(error: unknown): boolean {
  const message = String(error).toLowerCase()
  return /timeout|timed out|network|econn|socket|429|502|503|504/.test(message)
}

/** OAuth2 token 过期（401 / invalid_token）。 */
function isUnauthorizedMcpError(error: unknown): boolean {
  const message = String(error).toLowerCase()
  return /401|unauthorized|invalid_token|token expired/.test(message)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function normalizeAuth(value: unknown): McpAuth {
  if (value === null || typeof value !== 'object') return { type: 'none' }
  const record = value as Record<string, unknown>
  const type: McpAuthType =
    record.type === 'bearer' ||
    record.type === 'oauth2' ||
    record.type === 'authorizationCode' ||
    record.type === 'device'
      ? record.type
      : 'none'
  return {
    type,
    ...(typeof record.tokenRef === 'string' ? { tokenRef: record.tokenRef } : {}),
    ...(typeof record.clientId === 'string' ? { clientId: record.clientId } : {}),
    ...(typeof record.clientSecret === 'string' ? { clientSecret: record.clientSecret } : {}),
    ...(typeof record.tokenUrl === 'string' ? { tokenUrl: record.tokenUrl } : {}),
    ...(typeof record.authorizationUrl === 'string' ? { authorizationUrl: record.authorizationUrl } : {}),
    ...(typeof record.redirectUri === 'string' ? { redirectUri: record.redirectUri } : {}),
    ...(typeof record.pkce === 'boolean' ? { pkce: record.pkce } : {}),
    ...(typeof record.deviceAuthorizationUrl === 'string'
      ? { deviceAuthorizationUrl: record.deviceAuthorizationUrl }
      : {}),
    ...(Array.isArray(record.scopes) ? { scopes: record.scopes.filter((item): item is string => typeof item === 'string') } : {}),
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** device flow 端点推导：`https://host/token` → `https://host/device_authorization`。 */
function deriveDeviceAuthorizationUrl(tokenUrl: string | undefined): string | undefined {
  if (tokenUrl === undefined || tokenUrl.trim().length === 0) return undefined
  try {
    const url = new URL(tokenUrl)
    url.pathname = url.pathname.replace(/\/[^/]*$/, '/device_authorization')
    url.search = ''
    return url.toString()
  } catch {
    return undefined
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

/**
 * 把客户端回传的打码值还原成原值。
 *
 * 只在「键已存在且回传值 === 该键的打码结果」时还原：用户真的输入了一个
 * 长得像打码串的新值（或新增了键）不会被误伤。
 */
function restoreMasked(existing: Record<string, string>, incoming: Record<string, string>): Record<string, string> {
  const masked = maskSecrets(existing)
  const out: Record<string, string> = { ...incoming }
  for (const [key, value] of Object.entries(existing)) {
    if (masked[key] === incoming[key]) out[key] = value
  }
  return out
}
