/**
 * RPC 方法注册表与分发。
 *
 * 对齐 dsh-host-apiproxy 的 UNARY_ROUTES：方法名 → handler。handler 收到
 * 已解析的 payload，返回 value；失败抛 RpcFailure 或 Error，由传输层包成
 * RpcResult。
 */
import { fromError, ok, RpcFailure } from './protocol.js'

export type MethodHandler = (payload: any, signal?: AbortSignal) => Promise<unknown>

const routes = new Map<string, MethodHandler>()

/** 注册一个 unary 方法。 */
export function route(method: string, handler: MethodHandler): void {
  routes.set(method, handler)
}

/** 批量注册。 */
export function registerMethods(table: Record<string, MethodHandler>): void {
  for (const [method, handler] of Object.entries(table)) route(method, handler)
}

export function hasMethod(method: string): boolean {
  return routes.has(method)
}

/** 分发一次调用；返回 RpcResult。 */
export async function dispatch(method: string, payload: unknown, signal?: AbortSignal): Promise<ReturnType<typeof ok>> {
  const handler = routes.get(method)
  if (handler === undefined) {
    return { ok: false, error: { code: 'unknown-method', message: `unknown method "${method}"` } }
  }
  try {
    return ok(await handler(payload, signal))
  } catch (error) {
    return fromError(error)
  }
}

/** 未匹配时的错误。 */
export function unknownMethod(method: string): RpcFailure {
  return new RpcFailure('unknown-method', `unknown method "${method}"`)
}
