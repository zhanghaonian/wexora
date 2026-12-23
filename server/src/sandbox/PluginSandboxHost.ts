/**
 * 插件沙箱宿主（P0-01）。
 *
 * 每个沙箱插件一个**独立子进程**（`child_process.fork` + `ELECTRON_RUN_AS_NODE=1`）。
 * 父进程负责：
 *   - 把插件注册的 tool / HTTP 路由 / host 事件接到真实宿主；
 *   - 处理子进程发来的服务 RPC（settings / llm / sessions / …）；
 *   - 在卸载时终止整棵进程树。
 *
 * 与旧版 `worker_threads` 的区别：子进程没有共享内存，崩溃不会带垮主进程；
 * 环境变量是显式白名单（不继承 `process.env`）；`preload.ts` 按能力声明
 * 拦 fs / net / child_process / worker / 原生插件。
 *
 * 沙箱插件在 `package.json` 里声明 `"wexora": { "sandbox": true }`，或设置
 * `WEXORA_PLUGIN_SANDBOX=1` 强制所有 host 插件走沙箱。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PluginWebServerService } from '../services/pluginWebServer.js'
import type { ToolDefinition, ToolResult } from '../tools/registry.js'
import type { PluginCapabilities } from './capabilities.js'
import { findSandboxHelper as findHelper } from './helper.js'

export interface PluginSandboxHostOptions {
  entry: string
  config: unknown
  permissions: string[]
  /** 允许注入的服务名（已由权限白名单过滤）。 */
  services: string[]
  /**
   * 父进程侧允许调用的服务名（P0 越权修复）。
   *
   * 子进程里的插件代码可以直接写 IPC 帧（`process.send({type:'rpc', …})`），
   * 绕过 host.ts 的代理白名单；因此父进程必须按同一份白名单再校验一次。
   * 省略时退回 `services`（保持旧调用方兼容）。
   */
  allowedServices?: string[]
  /** 父进程侧的真实服务调用。 */
  callService: (service: string, method: string, args: unknown[]) => Promise<unknown>
  tools: { register(tool: ToolDefinition): void } | undefined
  webServer: PluginWebServerService | undefined
  events: { publish(method: string, payload: unknown): void } | undefined
  dataDir: string
  pluginDir: string
  /** 默认工作区（能力根 `workspace` 的落点）。 */
  workspaceDir?: string
  /** 插件能力声明（P0-01）。 */
  capabilities?: PluginCapabilities
  /** P0-1 后半段：用 OS 沙箱辅助进程（Job Object）启动。 */
  osSandbox?: boolean
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class PluginSandboxHost {
  private readonly child: ChildProcess
  private readonly pending = new Map<number, PendingCall>()
  private readonly toolCalls = new Map<number, PendingCall>()
  private readonly webCalls = new Map<number, PendingCall>()
  private readonly routes = new Map<string, { kind: 'exact' | 'prefix'; path: string }>()
  private readonly disposers: Array<() => void> = []
  /** 本插件已注册的工具名（卸载 / 冲突检测用）。 */
  private readonly toolNamesSet = new Set<string>()
  /** 父进程侧允许调用的服务集合（省略时等于 services）。 */
  private readonly allowedSet: Set<string>
  private seq = 0
  private closed = false
  readonly ready: Promise<void>

  constructor(private readonly options: PluginSandboxHostOptions) {
    this.allowedSet = new Set(options.allowedServices ?? options.services)
    const hostEntry = fileURLToPath(new URL('./host.js', import.meta.url))
    const init = {
      entry: options.entry,
      config: options.config,
      permissions: options.permissions,
      services: options.services,
      dataDir: options.dataDir,
      pluginDir: options.pluginDir,
      workspaceDir: options.workspaceDir ?? '',
    }
    // 环境变量显式白名单：不继承 process.env，插件拿不到父进程的密钥 /
    // NODE_OPTIONS / WEXORA_* 内部变量。
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      SYSTEMROOT: process.env.SYSTEMROOT ?? process.env.SystemRoot ?? '',
      TEMP: process.env.TEMP ?? process.env.TMP ?? '',
      TMP: process.env.TMP ?? process.env.TEMP ?? '',
      // `os.homedir()` 在 Windows 上读 USERPROFILE；不给会让依赖它的库拿到空值。
      USERPROFILE: process.env.USERPROFILE ?? '',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: process.env.NODE_ENV ?? 'production',
      WEXORA_PLUGIN_INIT: JSON.stringify(init),
      WEXORA_PLUGIN_CAPS: JSON.stringify(
        options.capabilities ?? { fs: { read: ['plugin'], write: ['data'] }, net: 'none', childProcess: false, worker: false, addons: false },
      ),
      WEXORA_PLUGIN_DIR: options.pluginDir,
      WEXORA_DATA_DIR: options.dataDir,
      WEXORA_WORKSPACE_DIR: options.workspaceDir ?? '',
    }
    const sandboxed = options.osSandbox === true
    this.sandboxed = sandboxed
    if (sandboxed) {
      this.child = this.spawnSandboxed(hostEntry, env)
    } else {
      this.child = fork(hostEntry, [], {
        cwd: options.pluginDir,
        env,
        execArgv: [],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      })
      this.child.stdout?.on('data', (chunk: Buffer) => {
        process.stdout.write(`[sandbox:${options.pluginDir}] ${chunk.toString()}`)
      })
      this.child.stderr?.on('data', (chunk: Buffer) => {
        process.stderr.write(`[sandbox:${options.pluginDir}] ${chunk.toString()}`)
      })
      this.child.on('message', (message: Record<string, unknown>) => this.onMessage(message))
    }
    this.child.on('error', (error) => this.fail(error))
    this.child.on('exit', (code) => {
      if (code !== 0 && !this.closed) this.fail(new Error(`sandbox process exited with code ${code}`))
    })
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
  }

  private readonly sandboxed: boolean

  /**
   * OS 沙箱模式：用 `wexora-sandbox.exe`（Job Object）起子进程，stdin/stdout
   * 走 JSON-lines。辅助进程缺失时抛错，由调用方回退到普通 fork。
   */
  private spawnSandboxed(hostEntry: string, env: NodeJS.ProcessEnv): ChildProcess {
    const helper = findSandboxHelper()
    if (helper === undefined) throw new Error('wexora-sandbox.exe 不存在，无法启用 OS 沙箱')
    const sandboxDir = path.join(this.options.dataDir, 'plugin-sandbox', path.basename(this.options.pluginDir))
    fs.mkdirSync(sandboxDir, { recursive: true })
    const child = spawn(
      helper,
      ['--plugin-dir', this.options.pluginDir, '--sandbox-dir', sandboxDir, '--', process.execPath, hostEntry],
      {
        cwd: this.options.pluginDir,
        env: { ...env, WEXORA_PLUGIN_STDIO: '1', WEXORA_DATA_DIR: sandboxDir },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    let buffer = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line.trim().length > 0) {
          try {
            this.onMessage(JSON.parse(line) as Record<string, unknown>)
          } catch {
            /* 忽略坏行 */
          }
        }
        index = buffer.indexOf('\n')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(`[sandbox:${this.options.pluginDir}] ${chunk.toString()}`)
    })
    return child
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
    try {
      if (this.sandboxed) {
        this.child.stdin?.write(`${JSON.stringify(message)}\n`)
      } else {
        this.child.send(message)
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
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
        try {
          this.registerTool(message)
        } catch (error) {
          this.send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      case 'unregister-tool': {
        // 工具表由 registry 管理；这里只记录，卸载时整体丢弃。
        const name = String(message.name ?? '')
        this.toolNamesSet.delete(name)
        return
      }
      case 'register-route': {
        try {
          this.registerRoute(message)
        } catch (error) {
          // 重复路径 / 非法路径不能把父进程的消息处理器打成未捕获异常。
          this.send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        }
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
    this.toolNamesSet.add(name)
  }

  /** 本插件已注册的工具名（父进程侧冲突检测用）。 */
  toolNames(): string[] {
    return [...this.toolNamesSet]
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
    const service = String(message.service ?? '')
    try {
      // 父进程侧白名单：子进程可以绕过 host.ts 的代理直接发 IPC，必须在这里
      // 再拦一次，否则 `permissions: ['tools']` 的插件也能调用 credentials。
      if (!this.allowedSet.has(service)) {
        throw new Error(`sandbox: service not allowed: ${service}`)
      }
      const result = await this.options.callService(
        service,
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
    let total = 0
    try {
      for await (const chunk of req) {
        const buffer = chunk as Buffer
        total += buffer.length
        // 请求体上限：插件路由不应成为内存放大器。
        if (total > 8 * 1024 * 1024) {
          if (!res.headersSent) res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('request body too large')
          return
        }
        chunks.push(buffer)
      }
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

  /** 卸载：通知子进程退出，超时后杀整棵进程树。 */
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
    this.toolNamesSet.clear()
    // 用 `send` 而不是 `child.send`：OS 沙箱模式下没有 Node IPC 通道，
    // 走 stdin JSON-lines；普通 fork 模式才用 process.send。
    this.send({ type: 'shutdown' })
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000)
      this.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    if (this.child.exitCode === null && this.child.signalCode === null) {
      // Windows 上 `child.kill()` 只杀直接子进程；插件起的孙子进程要 /T。
      try {
        execFileSync('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5_000,
        })
      } catch {
        this.child.kill('SIGKILL')
      }
    }
  }
}

/**
 * 找 OS 沙箱辅助进程（`wexora-sandbox.exe`）。
 *
 * 候选位置：
 *   1. 与编译产物同目录（`server/dist/sandbox/`）；
 *   2. 仓库内 `shell/launcher/`（开发态）；
 *   3. 打包态 `resources/sandbox/`。
 *
 * 找不到返回 undefined，调用方回退到普通 `fork`。
 */
function findSandboxHelper(): string | undefined {
  return findHelper()
}
