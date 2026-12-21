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

  /** 注册命名路由；重复 (kind, path) 抛错（与框架一致）。 */
  register(route: PluginWebRoute): () => void {
    const path = normalizePath(route.path)
    if (route.kind === 'exact') {
      if (this.exact.has(path)) throw new Error(`webServer.register: 重复的 exact 路由 ${path}`)
      this.exact.set(path, route.handler)
      return () => {
        if (this.exact.get(path) === route.handler) this.exact.delete(path)
      }
    }
    const existing = this.prefixes.find((row) => row.path === path)
    if (existing !== undefined) throw new Error(`webServer.register: 重复的 prefix 路由 ${path}`)
    const row = { path, handler: route.handler }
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
    this.upgrades.set(path, route.handler)
    return () => {
      if (this.upgrades.get(path) === route.handler) this.upgrades.delete(path)
    }
  }

  /** 占住 fallback 座位（未匹配请求的兜底）；第二个主人抛错。 */
  registerFallback(handler: PluginRouteHandler): () => void {
    if (this.fallbackHandler !== null) {
      throw new Error('webServer.registerFallback: fallback 已有主人')
    }
    this.fallbackHandler = handler
    return () => {
      if (this.fallbackHandler === handler) this.fallbackHandler = null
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
}
