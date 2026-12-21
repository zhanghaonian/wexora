/**
 * MCP 客户端：stdio（子进程 JSON-RPC）与 Streamable HTTP 两种传输。
 *
 * 对齐 alpha 的 mcp/client.py：
 *   - stdio 走 stdin/stdout 逐行 JSON-RPC 2.0；
 *   - http 走 POST，Accept 同时含 application/json 与 text/event-stream，
 *     响应可能是 JSON 或 SSE 帧；
 *   - 握手三步 initialize → notifications/initialized → tools/list。
 *
 * Windows 上 npx / uvx 是 .cmd 包装，直接 spawn 会 FileNotFoundError，
 * 因此这类命令统一经 `cmd /c`。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const PROTOCOL_VERSION = '2024-11-05'
export const DEFAULT_TIMEOUT = 30_000

export interface McpToolInfo {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpServerCapabilities {
  tools?: boolean
  resources?: boolean
  prompts?: boolean
}

export class McpError extends Error {
  constructor(
    message: string,
    public readonly retryable = false,
    /** HTTP 状态码（仅传输层可见），供上层判断是否需要重建会话。 */
    public readonly status?: number,
  ) {
    super(message)
    this.name = 'McpError'
  }
}

/** 这些状态码通常意味着会话过期 / 协议不兼容：清 session 重新握手有意义。 */
const SESSION_INVALID_STATUS = new Set([404, 406, 412])

// ------------------------------------------------------------------ stdio
class StdioTransport {
  private proc: ChildProcessWithoutNullStreams | null = null
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private nextId = 0
  private stderrTail = ''
  private sendChain: Promise<void> = Promise.resolve()
  /** 服务端 -> 客户端请求处理（roots/list / sampling…，P6-03）。 */
  private requestHandler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined

  setRequestHandler(handler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined): void {
    this.requestHandler = handler
  }

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env: Record<string, string>,
  ) {}

  /** Windows：npx / uvx / npm 是 .cmd，需要 cmd /c 包一层。 */
  private argv(): string[] {
    if (process.platform !== 'win32') return [this.command, ...this.args]
    const resolved = which(this.command) ?? this.command
    if (resolved.toLowerCase().endsWith('.cmd') || resolved.toLowerCase().endsWith('.bat')) {
      return ['cmd', '/c', resolved, ...this.args]
    }
    return [resolved, ...this.args]
  }

  private ensureStarted(): Promise<void> {
    if (this.proc !== null && this.proc.exitCode === null) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const argv = this.argv()
      let proc: ChildProcessWithoutNullStreams
      try {
        proc = spawn(argv[0] as string, (argv.slice(1) as string[]), {
          env: { ...process.env, ...this.env },
          windowsHide: true,
          // POSIX 独立成组：关闭时按组杀，避免 MCP server 的子孙进程残留。
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        }) as ChildProcessWithoutNullStreams
      } catch (error) {
        reject(new McpError(`启动 MCP 子进程失败：${String(error)}`))
        return
      }
      proc.on('error', (error) => {
        if (this.proc === null) reject(new McpError(`启动 MCP 子进程失败：${String(error)}`))
        this.failAll(String(error))
      })
      proc.on('exit', () => {
        this.failAll(this.stderrTail || '子进程已退出')
      })
      proc.stderr?.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString('utf-8')).slice(-2000)
      })
      const readLine = (buffer: Buffer): { line: string; rest: Buffer } => {
        const index = buffer.indexOf(0x0a)
        if (index < 0) return { line: '', rest: buffer }
        return { line: buffer.subarray(0, index).toString('utf-8'), rest: buffer.subarray(index + 1) }
      }
      let buffer = Buffer.alloc(0)
      proc.stdout?.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        for (;;) {
          const { line, rest } = readLine(buffer)
          if (line.length === 0) break
          buffer = rest
          const text = line.trim()
          if (text.length === 0) continue
          let message: Record<string, unknown>
          try {
            message = JSON.parse(text) as Record<string, unknown>
          } catch {
            continue
          }
          const id = message.id
          if (typeof id !== 'number') continue
          // 服务端主动请求（roots/list / sampling/createMessage）：先处理，
          // 再回 result / error。
          if (typeof message.method === 'string') {
            void (async () => {
              try {
                const result = await this.requestHandler?.(message.method as string, (message.params ?? {}) as Record<string, unknown>)
                this.send({ jsonrpc: '2.0', id, result: result ?? null })
              } catch (error) {
                this.send({
                  jsonrpc: '2.0',
                  id,
                  error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
                })
              }
            })()
            return
          }
          const entry = this.pending.get(id)
          if (entry === undefined) continue
          this.pending.delete(id)
          if (message.error !== undefined) {
            const err = message.error as { message?: unknown }
            entry.reject(new McpError(String(err.message ?? message.error)))
          } else {
            entry.resolve(message.result)
          }
        }
      })
      this.proc = proc
      resolve()
    })
  }

  private failAll(reason: string): void {
    const error = new McpError(`MCP 子进程已退出：${reason}`, true)
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  /** 子进程退出（或启动失败）后即视为失活，缓存层应重建会话。 */
  isAlive(): boolean {
    return this.proc !== null && this.proc.exitCode === null
  }

  /** 写一条 JSON-RPC 消息（服务端请求的响应，P6-03）。 */
  private send(message: Record<string, unknown>): void {
    this.sendChain = this.sendChain.then(
      () =>
        new Promise<void>((resolve) => {
          const proc = this.proc
          if (proc === null || proc.stdin === null) {
            resolve()
            return
          }
          proc.stdin.write(`${JSON.stringify(message)}\n`, () => resolve())
        }),
    )
  }

  async request(method: string, params: Record<string, unknown>, timeout: number): Promise<unknown> {
    await this.ensureStarted()
    this.nextId += 1
    const id = this.nextId
    const payload = { jsonrpc: '2.0', id, method, params }
    const line = `${JSON.stringify(payload)}\n`
    // 串行写：并发调用同一 stdio 会话时，交错写会让服务端收到半截报文。
    const write = this.sendChain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          const proc = this.proc
          if (proc === null || proc.stdin === null) {
            reject(new McpError('MCP 子进程未启动'))
            return
          }
          proc.stdin.write(line, (error) => (error ? reject(error) : resolve()))
        }),
    )
    this.sendChain = write.catch(() => undefined)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new McpError(`MCP 请求超时（${method}）`))
      }, timeout)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      void write.catch((error) => {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new McpError(String(error)))
      })
    })
  }

  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    await this.ensureStarted()
    const line = `${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`
    this.sendChain = this.sendChain.then(
      () =>
        new Promise<void>((resolve) => {
          const proc = this.proc
          if (proc === null || proc.stdin === null) {
            resolve()
            return
          }
          proc.stdin.write(line, () => resolve())
        }),
    ).catch(() => undefined)
    await this.sendChain
  }

  async close(): Promise<void> {
    const proc = this.proc
    this.proc = null
    this.failAll('会话已关闭')
    if (proc !== null && proc.exitCode === null) {
      const pid = proc.pid
      if (process.platform === 'win32') {
        if (pid !== undefined) {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        }
        proc.kill()
      } else if (pid !== undefined) {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          proc.kill('SIGKILL')
        }
      } else {
        proc.kill()
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
}

// ------------------------------------------------------------------ http
class HttpTransport {
  private sessionId = ''
  private nextId = 0
  /** initialize 后按服务端返回值协商，不再固定 2024-11-05。 */
  private protocolVersion = PROTOCOL_VERSION

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
  ) {}

  /** 会话失效时清空，下一次请求会走无 session-id 的 initialize。 */
  clearSession(): void {
    this.sessionId = ''
  }

  /** initialize 响应里服务端可能返回它接受的协议版本。 */
  negotiateVersion(version: unknown): void {
    if (typeof version === 'string' && version.length > 0) this.protocolVersion = version
  }

  async request(method: string, params: Record<string, unknown>, timeout: number): Promise<unknown> {
    this.nextId += 1
    const id = this.nextId
    const headers: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': this.protocolVersion,
      ...this.headers,
    }
    if (this.sessionId.length > 0) headers['mcp-session-id'] = this.sessionId
    let response: Response
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(timeout),
      })
    } catch (error) {
      throw new McpError(`请求 MCP 服务失败：${error instanceof Error ? error.message : String(error)}`, true)
    }
    const sessionId = response.headers.get('mcp-session-id')
    if (sessionId !== null) this.sessionId = sessionId
    if (response.status >= 400) {
      const body = (await response.text()).slice(0, 400)
      const hint = response.status === 406
        ? '（服务端要求 Accept 头同时包含 application/json 与 text/event-stream，或协议版本不兼容）'
        : response.status === 412
          ? '（服务端预处理失败，例如上游 MCP 代理子进程未启动）'
          : response.status === 404
            ? '（会话可能已过期）'
            : ''
      throw new McpError(`MCP 服务返回 ${response.status}：${body}${hint}`, false, response.status)
    }
    const message = await parseResponse(response)
    if (message === undefined) throw new McpError('MCP 响应里没有可解析的 JSON-RPC 消息')
    if (message.error !== undefined) {
      const err = message.error as { message?: unknown }
      throw new McpError(String(err.message ?? message.error))
    }
    return message.result
  }

  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    const headers: Record<string, string> = {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': this.protocolVersion,
      ...this.headers,
    }
    if (this.sessionId.length > 0) headers['mcp-session-id'] = this.sessionId
    try {
      await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', method, params }),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT),
      })
    } catch {
      /* 通知失败不影响主流程 */
    }
  }

  async close(): Promise<void> {
    // MCP Streamable HTTP：DELETE /mcp 显式终止会话；失败不影响进程退出。
    if (this.sessionId.length === 0) return
    const sessionId = this.sessionId
    this.sessionId = ''
    try {
      await fetch(this.url, {
        method: 'DELETE',
        headers: { ...this.headers, 'mcp-session-id': sessionId, 'mcp-protocol-version': this.protocolVersion },
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT),
      })
    } catch {
      /* 服务端可能不支持 DELETE，忽略 */
    }
  }
}

async function parseResponse(response: Response): Promise<Record<string, unknown> | undefined> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const text = await response.text()
  if (contentType.includes('text/event-stream')) {
    let found: Record<string, unknown> | undefined
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line.startsWith('data:')) continue
      const chunk = line.slice(5).trim()
      if (chunk.length === 0) continue
      try {
        const parsed = JSON.parse(chunk) as unknown
        if (typeof parsed === 'object' && parsed !== null) found = parsed as Record<string, unknown>
      } catch {
        /* 跳过非 JSON 帧 */
      }
    }
    return found
  }
  try {
    const parsed = JSON.parse(text) as unknown
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ 会话
export class McpSession {
  private constructor(private readonly transport: StdioTransport | HttpTransport) {}

  static forStdio(command: string, args: string[], env: Record<string, string>): McpSession {
    return new McpSession(new StdioTransport(command, args, env))
  }

  static forHttp(url: string, headers: Record<string, string>): McpSession {
    return new McpSession(new HttpTransport(url, headers))
  }

  serverInfo: Record<string, unknown> = {}
  capabilities: McpServerCapabilities = {}

  /** 会话是否仍然存活：stdio 子进程退出后为 false，缓存层据此重建。 */
  isAlive(): boolean {
    return this.transport instanceof HttpTransport || this.transport.isAlive()
  }

  /** 服务端 -> 客户端请求处理（roots/list / sampling，P6-03）。 */
  setRequestHandler(handler: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined): void {
    if (this.transport instanceof StdioTransport) this.transport.setRequestHandler(handler)
  }

  /**
   * 请求包装：HTTP 会话过期（404/406/412）时清空 session 重新握手并重试一次，
   * 避免 tools/call 因服务端重建而随机失败。initialize 自身不递归重试。
   */
  private async request(method: string, params: Record<string, unknown>, timeout: number): Promise<unknown> {
    try {
      return await this.transport.request(method, params, timeout)
    } catch (error) {
      if (
        error instanceof McpError &&
        error.status !== undefined &&
        SESSION_INVALID_STATUS.has(error.status) &&
        method !== 'initialize' &&
        this.transport instanceof HttpTransport
      ) {
        this.transport.clearSession()
        await this.initialize(timeout)
        return this.transport.request(method, params, timeout)
      }
      throw error
    }
  }

  async initialize(timeout = DEFAULT_TIMEOUT): Promise<Record<string, unknown>> {
    const result = (await this.transport.request(
      'initialize',
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'wexora-server', version: '0.1.0' },
      },
      timeout,
    )) as Record<string, unknown> | undefined
    this.serverInfo = result ?? {}
    // 按服务端返回值协商协议版本，后续请求头用协商后的版本。
    if (this.transport instanceof HttpTransport) this.transport.negotiateVersion(this.serverInfo.protocolVersion)
    const capabilities = this.serverInfo.capabilities
    this.capabilities =
      typeof capabilities === 'object' && capabilities !== null ? (capabilities as McpServerCapabilities) : {}
    await this.transport.notify('notifications/initialized', {})
    return this.serverInfo
  }

  async listTools(timeout = DEFAULT_TIMEOUT): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = []
    let cursor: string | undefined
    const seen = new Set<string>()
    for (let page = 0; page < 50; page += 1) {
      const params = cursor === undefined ? {} : { cursor }
      const result = (await this.request('tools/list', params, timeout)) as
        | { tools?: Array<Record<string, unknown>>; nextCursor?: string }
        | undefined
      for (const item of result?.tools ?? []) {
        if (typeof item.name !== 'string' || item.name.length === 0) continue
        tools.push({
          name: item.name,
          description: typeof item.description === 'string' ? item.description : '',
          inputSchema:
            typeof item.inputSchema === 'object' && item.inputSchema !== null
              ? (item.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} },
        })
      }
      const next = result?.nextCursor
      if (next === undefined || next.length === 0 || seen.has(next)) break
      seen.add(next)
      cursor = next
    }
    return tools
  }

  async callTool(name: string, args: Record<string, unknown>, timeout = DEFAULT_TIMEOUT): Promise<unknown> {
    return this.request('tools/call', { name, arguments: args }, timeout)
  }

  /** MCP resources（P6-02）。 */
  async listResources(timeout = DEFAULT_TIMEOUT): Promise<Array<{ uri: string; name: string; mimeType?: string }>> {
    const result = (await this.request('resources/list', {}, timeout)) as
      | { resources?: Array<Record<string, unknown>> }
      | undefined
    return (result?.resources ?? [])
      .filter((item) => typeof item.uri === 'string')
      .map((item) => ({
        uri: String(item.uri),
        name: typeof item.name === 'string' ? item.name : String(item.uri),
        ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}),
      }))
  }

  async readResource(uri: string, timeout = DEFAULT_TIMEOUT): Promise<unknown> {
    return this.request('resources/read', { uri }, timeout)
  }

  /** MCP prompts（P6-02）。 */
  async listPrompts(timeout = DEFAULT_TIMEOUT): Promise<Array<{ name: string; description?: string }>> {
    const result = (await this.request('prompts/list', {}, timeout)) as
      | { prompts?: Array<Record<string, unknown>> }
      | undefined
    return (result?.prompts ?? [])
      .filter((item) => typeof item.name === 'string')
      .map((item) => ({
        name: String(item.name),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      }))
  }

  async getPrompt(name: string, args: Record<string, unknown> = {}, timeout = DEFAULT_TIMEOUT): Promise<unknown> {
    return this.request('prompts/get', { name, arguments: args }, timeout)
  }

  async close(): Promise<void> {
    if (this.transport instanceof StdioTransport) await this.transport.close()
  }
}

/** 解析可执行文件路径（Windows 上区分 .cmd）。 */
function which(command: string): string | undefined {
  if (command.includes('/') || command.includes('\\')) return command
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((item) => item.length > 0)
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : ['']
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command + ext)
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        /* 继续找 */
      }
    }
  }
  return undefined
}
