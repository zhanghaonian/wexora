/**
 * 插件沙箱 worker 入口（P0-07）。
 *
 * 由 `PluginSandboxHost` 用 `worker_threads` 拉起。插件代码在独立 JS realm
 * 里执行，拿不到主线程的 `require` / `process` / 宿主服务；只能通过
 * `parentPort` 调用白名单内的宿主服务。
 *
 * 能力面：
 *   - `ctx.tools.register` → 父进程注册一个转发工具；
 *   - `ctx.events.publish` → 父进程广播 host 事件；
 *   - `ctx.webServer.register` → 父进程注册 HTTP 路由，请求转发回 worker；
 *   - 其他服务（settings / llm / sessions / workspace / credentials / fs /
 *     loader）→ 通用 RPC 代理。
 *
 * 不支持的形态：`registerUpgrade` / `registerFallback`、流式响应、二进制
 * 请求体以外的复杂 Node stream。沙箱插件应使用简单 JSON / 文本路由。
 */
import { EventEmitter } from 'node:events'
import { parentPort, workerData, type MessagePort } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'

interface InitData {
  entry: string
  config: unknown
  permissions: string[]
  services: string[]
  dataDir: string
  pluginDir: string
}

const init = workerData as InitData
const parent = parentPort
if (parent === null) throw new Error('sandbox host requires parentPort')
// 收窄后的类型要落到一个非空变量上：`post()` 是函数声明（会提升），
// TS 不会把上面的 null 检查带进函数体，直接写 `port.postMessage` 会报 possibly null。
const port: MessagePort = parent

const ctx = new Context()
// `events` / `logger` 是 cordis 内建服务，直接 provide 会与根 fiber 冲突；
// 用 isolate 开一个独立作用域，插件看到的是我们的代理 / 本地实现。
const scope = ctx.isolate('logger').isolate('events')
const provided = new Set<string>()
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
let seq = 0

function post(message: unknown): void {
  port.postMessage(message)
}

function rpc(service: string, method: string, args: unknown[]): Promise<unknown> {
  const id = ++seq
  return new Promise<unknown>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    post({ type: 'rpc', id, service, method, args })
  })
}

/** 通用服务代理：任意方法调用都转发给父进程。 */
function makeProxy(service: string): Record<string, unknown> {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (typeof prop !== 'string') return undefined
        return (...args: unknown[]) => rpc(service, prop, args)
      },
    },
  )
}

// ------------------------------------------------------------------ 本地服务

scope.provide('wexora', {
  host: 'wexora',
  version: 'sandbox',
  dataDir: init.dataDir,
  pluginDir: init.pluginDir,
})
provided.add('wexora')

scope.provide('logger', {
  info: (message: unknown, ...rest: unknown[]) => post({ type: 'log', level: 'info', message: [message, ...rest] }),
  warn: (message: unknown, ...rest: unknown[]) => post({ type: 'log', level: 'warn', message: [message, ...rest] }),
  error: (message: unknown, ...rest: unknown[]) => post({ type: 'log', level: 'error', message: [message, ...rest] }),
  debug: (message: unknown, ...rest: unknown[]) => post({ type: 'log', level: 'debug', message: [message, ...rest] }),
})
provided.add('logger')

// ------------------------------------------------------------------ 工具

const tools = new Map<string, { run: (args: Record<string, unknown>) => Promise<unknown> }>()

if (init.services.includes('tools')) {
  scope.provide('tools', {
    register(tool: {
      name: string
      description?: string
      inputSchema?: Record<string, unknown>
      run: (args: Record<string, unknown>) => Promise<unknown>
    }) {
      tools.set(tool.name, tool)
      post({
        type: 'register-tool',
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
      })
      return () => {
        tools.delete(tool.name)
        post({ type: 'unregister-tool', name: tool.name })
      }
    },
  })
  provided.add('tools')
}

// ------------------------------------------------------------------ 事件

if (init.services.includes('events')) {
  const local = new EventEmitter()
  scope.provide('events', {
    publish(method: string, payload: unknown) {
      post({ type: 'event', method, payload })
    },
    emit(method: string, ...args: unknown[]) {
      local.emit(method, ...args)
      post({ type: 'event', method, payload: args })
    },
    on(method: string, listener: (...args: unknown[]) => void) {
      local.on(method, listener)
      return () => local.off(method, listener)
    },
    once(method: string, listener: (...args: unknown[]) => void) {
      local.once(method, listener)
      return () => local.off(method, listener)
    },
    off(method: string, listener: (...args: unknown[]) => void) {
      local.off(method, listener)
      return true
    },
  })
  provided.add('events')
}

// ------------------------------------------------------------------ webServer

const routes = new Map<string, (req: unknown, res: unknown) => unknown>()
let routeSeq = 0

if (init.services.includes('webServer')) {
  scope.provide('webServer', {
    register(route: { kind?: 'exact' | 'prefix'; path: string; handler: (req: unknown, res: unknown) => unknown }) {
      const id = `route-${++routeSeq}`
      routes.set(id, route.handler)
      post({ type: 'register-route', id, kind: route.kind ?? 'exact', path: route.path })
      return () => {
        routes.delete(id)
        post({ type: 'unregister-route', id })
      }
    },
    registerUpgrade() {
      throw new Error('sandbox: webServer.registerUpgrade is not supported')
    },
    registerFallback() {
      throw new Error('sandbox: webServer.registerFallback is not supported')
    },
  })
  provided.add('webServer')
}

// ------------------------------------------------------------------ 其他服务

for (const service of init.services) {
  if (provided.has(service)) continue
  scope.provide(service, makeProxy(service))
  provided.add(service)
}

// ------------------------------------------------------------------ 插件加载

interface CordisPluginLike {
  inject?: string[] | Record<string, unknown>
  apply?: (ctx: Context, config: unknown) => unknown
  default?: CordisPluginLike
}

function resolvePlugin(mod: Record<string, unknown>): CordisPluginLike | undefined {
  const direct = mod as CordisPluginLike
  if (typeof direct.apply === 'function') return direct
  const fallback = mod.default as CordisPluginLike | undefined
  if (fallback !== undefined) {
    if (typeof fallback.apply === 'function') return fallback
    if (typeof fallback === 'function') return { apply: fallback as CordisPluginLike['apply'] }
  }
  return undefined
}

function injectKeys(plugin: CordisPluginLike): string[] {
  if (Array.isArray(plugin.inject)) return plugin.inject.filter((key): key is string => typeof key === 'string')
  if (plugin.inject !== null && typeof plugin.inject === 'object') return Object.keys(plugin.inject)
  return []
}

let fiber: { dispose?: () => Promise<void> } | undefined

try {
  const mod = (await import(pathToFileURL(init.entry).href)) as Record<string, unknown>
  const plugin = resolvePlugin(mod)
  if (plugin === undefined) throw new Error('sandbox: plugin entry has no apply export')
  const missing = injectKeys(plugin).filter((key) => !provided.has(key))
  if (missing.length > 0) throw new Error(`sandbox: missing services ${missing.join(', ')}`)
  // cordis 的 `plugin()` 是泛型，`plugin as never` 会把 config 参数也推成 never。
  // 这里把签名摊平成非泛型形式，配置按 unknown 传入。
  const applyPlugin = scope.plugin as unknown as (
    plugin: CordisPluginLike,
    config: unknown,
  ) => { dispose?: () => Promise<void> }
  const applied = applyPlugin(plugin, init.config)
  fiber = applied
  post({ type: 'ready' })
} catch (error) {
  post({ type: 'error', message: error instanceof Error ? error.message : String(error) })
}

// ------------------------------------------------------------------ 父进程消息

type SandboxRequest = EventEmitter & {
  method: string
  url: string
  headers: Record<string, string>
  body: Buffer
  pipe: (dest: { write: (chunk: Buffer) => void; end: () => void }) => unknown
}

function makeRequest(message: {
  method: string
  url: string
  headers: Record<string, string>
  body: string
}): SandboxRequest {
  const emitter = new EventEmitter() as SandboxRequest
  const body = Buffer.from(message.body ?? '', 'base64')
  emitter.method = message.method
  emitter.url = message.url
  emitter.headers = message.headers
  emitter.body = body
  emitter.pipe = (dest: { write: (chunk: Buffer) => void; end: () => void }) => {
    if (body.length > 0) dest.write(body)
    dest.end()
    return dest
  }
  setImmediate(() => {
    if (body.length > 0) emitter.emit('data', body)
    emitter.emit('end')
  })
  return emitter
}

function makeResponse(id: number): {
  statusCode: number
  headersSent: boolean
  writableEnded: boolean
  setHeader: (name: string, value: unknown) => unknown
  getHeader: (name: string) => unknown
  writeHead: (status: number, headers?: Record<string, unknown>) => unknown
  write: (chunk: unknown) => boolean
  end: (chunk?: unknown) => void
} {
  const chunks: Buffer[] = []
  const headers: Record<string, string> = {}
  let status = 200
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, value: unknown) {
      headers[name] = String(value)
      return res
    },
    getHeader(name: string) {
      return headers[name]
    },
    writeHead(next: number, nextHeaders?: Record<string, unknown>) {
      status = next
      res.statusCode = next
      res.headersSent = true
      for (const [key, value] of Object.entries(nextHeaders ?? {})) headers[key] = String(value)
      return res
    },
    write(chunk: unknown) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      return true
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      res.writableEnded = true
      post({
        type: 'web-response',
        id,
        status,
        headers,
        body: Buffer.concat(chunks).toString('base64'),
      })
    },
  }
  return res
}

port.on('message', (message: Record<string, unknown>) => {
  void (async () => {
    const type = String(message.type ?? '')
    switch (type) {
      case 'rpc-response': {
        const id = Number(message.id)
        pending.get(id)?.resolve(message.result)
        pending.delete(id)
        return
      }
      case 'rpc-error': {
        const id = Number(message.id)
        pending.get(id)?.reject(new Error(String(message.error ?? 'sandbox rpc failed')))
        pending.delete(id)
        return
      }
      case 'call-tool': {
        const id = Number(message.id)
        const name = String(message.name ?? '')
        const tool = tools.get(name)
        if (tool === undefined) {
          post({ type: 'tool-result', id, error: `sandbox: unknown tool ${name}` })
          return
        }
        try {
          const result = await tool.run((message.args ?? {}) as Record<string, unknown>)
          post({ type: 'tool-result', id, result: result ?? null })
        } catch (error) {
          post({ type: 'tool-result', id, error: error instanceof Error ? error.message : String(error) })
        }
        return
      }
      case 'web-request': {
        const id = Number(message.id)
        const handler = routes.get(String(message.routeId ?? ''))
        if (handler === undefined) {
          post({ type: 'web-response', id, status: 404, headers: {}, body: '' })
          return
        }
        const req = makeRequest({
          method: String(message.method ?? 'GET'),
          url: String(message.url ?? '/'),
          headers: (message.headers ?? {}) as Record<string, string>,
          body: String(message.body ?? ''),
        })
        const res = makeResponse(id)
        try {
          await handler(req, res)
        } catch (error) {
          if (!res.writableEnded) {
            res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
            res.end(String(error))
          }
        }
        return
      }
      case 'shutdown': {
        try {
          await fiber?.dispose?.()
        } catch {
          /* ignore */
        }
        post({ type: 'closed' })
        process.exit(0)
        return
      }
      default:
        return
    }
  })()
})
