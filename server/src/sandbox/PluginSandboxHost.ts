/**
 * 插件沙箱宿主（P0-07）。
 *
 * 每个沙箱插件一个 `worker_threads` Worker。父进程负责：
 *   - 把插件注册的 tool / HTTP 路由 / host 事件接到真实宿主；
 *   - 处理 worker 发来的服务 RPC（settings / llm / sessions / …）；
 *   - 在卸载时终止 worker。
 *
 * 沙箱插件在 `package.json` 里声明 `"wexora": { "sandbox": true }`，或设置
 * `WEXORA_PLUGIN_SANDBOX=1` 强制所有 host 插件走沙箱。
 */
import { Worker } from 'node:worker_threads'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PluginWebServerService } from '../services/pluginWebServer.js'
import type { ToolDefinition, ToolResult } from '../tools/registry.js'

export interface PluginSandboxHostOptions {
  entry: string
  config: unknown
  permissions: string[]
  /** 允许注入的服务名（已由权限白名单过滤）。 */
  services: string[]
  /** 父进程侧的真实服务调用。 */
  callService: (service: string, method: string, args: unknown[]) => Promise<unknown>
  tools: { register(tool: ToolDefinition): void } | undefined
  webServer: PluginWebServerService | undefined
  events: { publish(method: string, payload: unknown): void } | undefined
  dataDir: string
  pluginDir: string
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class PluginSandboxHost {
  private readonly worker: Worker
  private readonly pending = new Map<number, PendingCall>()
  private readonly toolCalls = new Map<number, PendingCall>()
  private readonly webCalls = new Map<number, PendingCall>()
  private readonly routes = new Map<string, { kind: 'exact' | 'prefix'; path: string }>()
  private readonly disposers: Array<() => void> = []
  private seq = 0
  private closed = false
  readonly ready: Promise<void>

  constructor(private readonly options: PluginSandboxHostOptions) {
    this.worker = new Worker(new URL('./host.js', import.meta.url), {
      workerData: {
        entry: options.entry,
        config: options.config,
        permissions: options.permissions,
        services: options.services,
        dataDir: options.dataDir,
        pluginDir: options.pluginDir,
      },
      resourceLimits: {
        maxOldGenerationSizeMb: 256,
        maxYoungGenerationSizeMb: 64,
      },
    })
    this.worker.on('message', (message: Record<string, unknown>) => this.onMessage(message))
    this.worker.on('error', (error) => this.fail(error))
    this.worker.on('exit', (code) => {
      if (code !== 0 && !this.closed) this.fail(new Error(`sandbox worker exited with code ${code}`))
    })
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
  }

  private readyResolve: (() => void) | undefined
  private readyReject: ((error: Error) => void) | undefined

  private fail(error: Error): void {
    this.readyReject?.(error)
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    for (const pending of this.toolCalls.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.toolCalls.clear()
    for (const pending of this.webCalls.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.webCalls.clear()
  }

  private nextId(): number {
    this.seq += 1
    return this.seq
  }

  private send(message: Record<string, unknown>): void {
    this.worker.postMessage(message)
  }

  private onMessage(message: Record<string, unknown>): void {
    const type = String(message.type ?? '')
    switch (type) {
      case 'ready': {
        this.readyResolve?.()
        this.readyResolve = undefined
        return
      }
      case 'error': {
        this.fail(new Error(String(message.message ?? 'sandbox plugin failed')))
        return
      }
      case 'log': {
        const level = String(message.level ?? 'info')
        const args = Array.isArray(message.message) ? message.message : [message.message]
        const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
        fn('[sandbox]', ...args)
        return
      }
      case 'register-tool': {
        this.registerTool(message)
        return
      }
      case 'unregister-tool': {
        // 工具表由 registry 管理；这里只记录，卸载时整体丢弃。
        return
      }
      case 'register-route': {
        this.registerRoute(message)
        return
      }
      case 'unregister-route': {
        const id = String(message.id ?? '')
        this.routes.delete(id)
        return
      }
      case 'event': {
        this.options.events?.publish(String(message.method ?? ''), message.payload)
        return
      }
      case 'rpc': {
        void this.handleRpc(message)
        return
      }
      case 'rpc-response': {
        const id = Number(message.id)
        const pending = this.pending.get(id)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          this.pending.delete(id)
          pending.resolve(message.result)
        }
        return
      }
      case 'rpc-error': {
        const id = Number(message.id)
        const pending = this.pending.get(id)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          this.pending.delete(id)
          pending.reject(new Error(String(message.error ?? 'sandbox rpc failed')))
        }
        return
      }
      case 'tool-result': {
        const id = Number(message.id)
        const pending = this.toolCalls.get(id)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          this.toolCalls.delete(id)
          if (typeof message.error === 'string') pending.reject(new Error(message.error))
          else pending.resolve(message.result)
        }
        return
      }
      case 'web-response': {
        const id = Number(message.id)
        const pending = this.webCalls.get(id)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          this.webCalls.delete(id)
          pending.resolve(message)
        }
        return
      }
      case 'closed': {
        this.closed = true
        return
      }
      default:
        return
    }
  }

  private registerTool(message: Record<string, unknown>): void {
    if (this.options.tools === undefined) return
    const name = String(message.name ?? '')
    if (name.length === 0) return
    const description = String(message.description ?? '')
    const inputSchema =
      message.inputSchema !== null && typeof message.inputSchema === 'object'
        ? (message.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {} }
    this.options.tools.register({
      name,
      description,
      inputSchema,
      run: async (args: Record<string, unknown>): Promise<ToolResult> => {
        try {
          const result = await this.callTool(name, args)
          return { output: result, content: typeof result === 'string' ? result : JSON.stringify(result) }
        } catch (error) {
          return {
            content: error instanceof Error ? error.message : String(error),
            isError: true,
            error: { code: 'SANDBOX_TOOL_FAILED', message: String(error) },
          }
        }
      },
    })
  }

  private registerRoute(message: Record<string, unknown>): void {
    if (this.options.webServer === undefined) return
    const id = String(message.id ?? '')
    const path = String(message.path ?? '')
    const kind = message.kind === 'prefix' ? 'prefix' : 'exact'
    if (id.length === 0 || path.length === 0) return
    this.routes.set(id, { kind, path })
    const dispose = this.options.webServer.register({
      kind,
      path,
      handler: (req, res) => {
        void this.handleWeb(id, req, res)
      },
    })
    this.disposers.push(dispose)
  }

  private callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId()
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.toolCalls.delete(id)
        reject(new Error(`sandbox tool timeout: ${name}`))
      }, 120_000)
      this.toolCalls.set(id, { resolve, reject, timer })
      this.send({ type: 'call-tool', id, name, args })
    })
  }

  private async handleRpc(message: Record<string, unknown>): Promise<void> {
    const id = Number(message.id)
    try {
      const result = await this.options.callService(
        String(message.service ?? ''),
        String(message.method ?? ''),
        Array.isArray(message.args) ? message.args : [],
      )
      this.send({ type: 'rpc-response', id, result: result ?? null })
    } catch (error) {
      this.send({ type: 'rpc-error', id, error: error instanceof Error ? error.message : String(error) })
    }
  }

  private async handleWeb(id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    try {
      for await (const chunk of req) chunks.push(chunk as Buffer)
    } catch {
      /* 客户端断开 */
    }
    const callId = this.nextId()
    try {
      const response = (await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.webCalls.delete(callId)
          reject(new Error('sandbox web timeout'))
        }, 120_000)
        this.webCalls.set(callId, {
          resolve: (value) => resolve(value as Record<string, unknown>),
          reject,
          timer,
        })
        this.send({
          type: 'web-request',
          id: callId,
          routeId: id,
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers as Record<string, string>,
          body: Buffer.concat(chunks).toString('base64'),
        })
      })) as Record<string, unknown>
      const status = typeof response.status === 'number' ? response.status : 200
      const headers = (response.headers ?? {}) as Record<string, string>
      res.writeHead(status, headers)
      res.end(Buffer.from(String(response.body ?? ''), 'base64'))
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`sandbox web error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 卸载：通知 worker 退出，超时后强杀。 */
  async dispose(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    this.disposers.length = 0
    this.send({ type: 'shutdown' })
    await Promise.race([
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000)
        this.worker.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 2_500)),
    ])
    await this.worker.terminate().catch(() => undefined)
  }
}
