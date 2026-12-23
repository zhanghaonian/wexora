/**
 * 插件宿主 webServer 服务（dsh-host-webserver 的兼容垫片）。
 *
 * 框架的 host 插件用 `ctx.webServer` 挂 HTTP / upgrade 路由（如移动 API、
 * 自定义面板）。Wexora 后端不是宿主，但它是真正的 node:http 服务，
 * 因此这里实现同一套服务面：路由注册表 + 匹配，由 `server.ts` 在 404 前
 * 消费。插件与框架一样调 `register` / `registerUpgrade` / `registerFallback`，
 * 拿回 disposer。
 *
 * 与框架一致：exact 命中优先，其后最长前缀；同 (kind, path) 重复注册抛错；
 * fallback 只有一个主人。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

export type PluginRouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
export type PluginUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => void | Promise<void>

export interface PluginWebRoute {
  kind: 'exact' | 'prefix'
  /** 绝对路径，无尾斜杠。 */
  path: string
  handler: PluginRouteHandler
}

export interface PluginUpgradeRoute {
  /** 绝对路径，无尾斜杠。 */
  path: string
  handler: PluginUpgradeHandler
}

function normalizePath(path: string): string {
  const trimmed = path.trim()
  if (trimmed.length === 0 || !trimmed.startsWith('/')) {
    throw new Error(`webServer.register: path 必须是绝对路径（收到 ${JSON.stringify(path)}）`)
  }
  // 查询串 / 片段 / 反斜杠 / NUL / `..` 段一律拒绝：匹配用的是
  // `new URL(req.url).pathname`（已归一化），带这些字符的注册永远匹配不上，
  // 而且 `..` 可能让「前缀路由」在语义上覆盖非预期路径。
  if (/[?#\\\0]/.test(trimmed)) {
    throw new Error(`webServer.register: path 含非法字符（收到 ${JSON.stringify(path)}）`)
  }
  const segments = trimmed.split('/')
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    throw new Error(`webServer.register: path 不能包含 . / .. 段（收到 ${JSON.stringify(path)}）`)
  }
  return trimmed.replace(/\/+$/, '') || '/'
}

export class PluginWebServerService {
  /** 由宿主在 listen 后回填（真实绑定端口）。 */
  host = '127.0.0.1'
  port = 0

  private readonly exact = new Map<string, PluginRouteHandler>()
  private readonly prefixes: { path: string; handler: PluginRouteHandler }[] = []
  private readonly upgrades = new Map<string, PluginUpgradeHandler>()
  private fallbackHandler: PluginRouteHandler | null = null
  /**
   * 可选的本机 token（与 server.ts 的 RPC bearer 同源）。
   *
   * 插件路由在 server.ts 里位于内置端点之后，只受 Origin 校验保护；本机
   * curl / 无 Origin 请求仍可直达。设置 token 后，插件路由要求
   * `Authorization: Bearer <token>`。构造时默认跟随 `WEXORA_SERVER_TOKEN`
   * （壳每次拉起后端都会生成），可用 `WEXORA_PLUGIN_ROUTE_AUTH=0` 关闭。
   */
  private token: string | null = null

  constructor() {
    // 默认跟随本机 RPC token：壳每次拉起后端都会生成 `WEXORA_SERVER_TOKEN`，
    // 插件路由与 `/api/*` 采用同一套凭证。显式 `WEXORA_PLUGIN_ROUTE_AUTH=0`
    // 可关闭（例如某个插件面板需要浏览器直接导航、无法自定义请求头）。
    if (process.env.WEXORA_PLUGIN_ROUTE_AUTH !== '0') {
      this.setToken(process.env.WEXORA_SERVER_TOKEN)
    }
  }

  /** 设置 / 清除插件路由的 bearer token。 */
  setToken(token: string | null | undefined): void {
    const value = token?.trim()
    this.token = value !== undefined && value.length > 0 ? value : null
  }

  /** 当前是否启用了路由鉴权。 */
  get requiresToken(): boolean {
    return this.token !== null
  }

  private authorized(req: IncomingMessage): boolean {
    if (this.token === null) return true
    return req.headers.authorization === `Bearer ${this.token}`
  }

  /**
   * 给 HTTP handler 套上鉴权：未授权直接 401，不进入插件代码。
   *
   * 这里在**调用时**读 `this.token`，而不是注册时：宿主可能在插件注册之后
   * 才回填 token（listen 后），注册时快照会让已注册路由绕过鉴权。
   */
  private guard(handler: PluginRouteHandler): PluginRouteHandler {
    return (req, res) => {
      if (this.authorized(req)) return handler(req, res)
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('unauthorized')
    }
  }

  /** 注册命名路由；重复 (kind, path) 抛错（与框架一致）。 */
  register(route: PluginWebRoute): () => void {
    const path = normalizePath(route.path)
    const handler = this.guard(route.handler)
    if (route.kind === 'exact') {
      if (this.exact.has(path)) throw new Error(`webServer.register: 重复的 exact 路由 ${path}`)
      this.exact.set(path, handler)
      return () => {
        if (this.exact.get(path) === handler) this.exact.delete(path)
      }
    }
    const existing = this.prefixes.find((row) => row.path === path)
    if (existing !== undefined) throw new Error(`webServer.register: 重复的 prefix 路由 ${path}`)
    const row = { path, handler }
    this.prefixes.push(row)
    // 最长前缀优先，避免插入顺序影响匹配。
    this.prefixes.sort((a, b) => b.path.length - a.path.length)
    return () => {
      const index = this.prefixes.indexOf(row)
      if (index >= 0) this.prefixes.splice(index, 1)
    }
  }

  /** 注册 exact upgrade 路由；重复路径抛错。 */
  registerUpgrade(route: PluginUpgradeRoute): () => void {
    const path = normalizePath(route.path)
    if (this.upgrades.has(path)) throw new Error(`webServer.registerUpgrade: 重复的 upgrade 路由 ${path}`)
    const handler: PluginUpgradeHandler = (req, socket, head) => {
      if (!this.authorized(req)) {
        socket.destroy()
        return
      }
      return route.handler(req, socket, head)
    }
    this.upgrades.set(path, handler)
    return () => {
      if (this.upgrades.get(path) === handler) this.upgrades.delete(path)
    }
  }

  /** 占住 fallback 座位（未匹配请求的兜底）；第二个主人抛错。 */
  registerFallback(handler: PluginRouteHandler): () => void {
    if (this.fallbackHandler !== null) {
      throw new Error('webServer.registerFallback: fallback 已有主人')
    }
    const guarded = this.guard(handler)
    this.fallbackHandler = guarded
    return () => {
      if (this.fallbackHandler === guarded) this.fallbackHandler = null
    }
  }

  /** HTTP 请求匹配：exact → 最长前缀 → fallback。 */
  match(pathname: string): PluginRouteHandler | null {
    const exact = this.exact.get(pathname)
    if (exact !== undefined) return exact
    for (const row of this.prefixes) {
      if (pathname === row.path || pathname.startsWith(`${row.path}/`)) return row.handler
    }
    return this.fallbackHandler
  }

  /** upgrade 请求匹配（只 exact）。 */
  matchUpgrade(pathname: string): PluginUpgradeHandler | null {
    return this.upgrades.get(pathname) ?? null
  }

  /** 当前路由快照（诊断 / 测试用）。 */
  list(): Array<{ kind: 'exact' | 'prefix' | 'upgrade' | 'fallback'; path: string }> {
    return [
      ...[...this.exact.keys()].map((path) => ({ kind: 'exact' as const, path })),
      ...this.prefixes.map((row) => ({ kind: 'prefix' as const, path: row.path })),
      ...[...this.upgrades.keys()].map((path) => ({ kind: 'upgrade' as const, path })),
      ...(this.fallbackHandler === null ? [] : [{ kind: 'fallback' as const, path: '*' }]),
    ]
  }

  /** 清空全部路由（插件卸载 / 测试隔离用）。 */
  clear(): void {
    this.exact.clear()
    this.prefixes.length = 0
    this.upgrades.clear()
    this.fallbackHandler = null
  }
}
