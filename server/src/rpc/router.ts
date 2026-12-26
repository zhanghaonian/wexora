/**
 * RPC 方法注册表与分发。
 *
 * 对齐 dsh-host-apiproxy 的 UNARY_ROUTES：方法名 → handler。handler 收到
 * 已解析的 payload，返回 value；失败抛 RpcFailure 或 Error，由传输层包成
 * RpcResult。
 */
import { fromError, ok, RpcFailure } from './protocol.js'
import { runWithToolTrace } from '../services/toolPermissions.js'

export type MethodHandler = (payload: any, signal?: AbortSignal) => Promise<unknown>

const routes = new Map<string, MethodHandler>()
const routeSites = new Map<string, string>()

function registrationSite(): string {
  const lines = new Error().stack?.split('\n') ?? []
  const frame = lines.find(
    (line, index) =>
      index > 1 &&
      !line.includes('rpc/router.ts') &&
      !line.includes('rpc\\router.ts') &&
      !line.includes('rpc/router.js') &&
      !line.includes('rpc\\router.js'),
  )
  return (frame ?? lines[2] ?? 'unknown').trim()
}

/** 注册一个 unary 方法。E-3：重复注册覆盖时 console.warn 打出两次注册的 file:line，不再静默覆盖。 */
export function route(method: string, handler: MethodHandler): void {
  const site = registrationSite()
  if (routes.has(method)) {
    console.warn(
      `[wexora-rpc] duplicate route "${method}": first registered at ${routeSites.get(method) ?? 'unknown'}, overridden at ${site}`,
    )
  }
  routeSites.set(method, site)
  routes.set(method, handler)
}

/** E-3：返回运行时真实注册的 RPC 方法名列表（供契约门禁读取）。 */
export function listRoutes(): string[] {
  return [...routes.keys()]
}

/** 批量注册。 */
export function registerMethods(table: Record<string, MethodHandler>): void {
  for (const [method, handler] of Object.entries(table)) route(method, handler)
}

export function hasMethod(method: string): boolean {
  return routes.has(method)
}

/** 分发一次调用；返回 RpcResult。 */
export async function dispatch(method: string, payload: unknown, signal?: AbortSignal, rpcId?: string | number): Promise<ReturnType<typeof ok>> {
  const handler = routes.get(method)
  if (handler === undefined) {
    return { ok: false, error: { code: 'unknown-method', message: `unknown method "${method}"` } }
  }
  try {
    return ok(await runWithToolTrace(rpcId === undefined ? {} : { rpcId }, () => handler(payload, signal)))
  } catch (error) {
    return fromError(error)
  }
}

/** 未匹配时的错误。 */
export function unknownMethod(method: string): RpcFailure {
  return new RpcFailure('unknown-method', `unknown method "${method}"`)
}
