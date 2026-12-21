/**
 * RPC 协议类型。
 *
 * 对齐 `@deepseek-ai/dsh-host-apiproxy` 的 wire 契约：
 *   - unary 请求：POST /api/<method>，body 为 ClientRequest
 *   - unary 响应：ServerResponse，result 为 RpcResult
 *   - 事件下行：GET /api/events.mux / events.host，SSE 帧为 ServerRequest
 *
 * 参考：dsh-host-apiproxy/lib/types/api/rpc.d.ts 与 lib/index.js::UNARY_ROUTES。
 */

/** 一元调用的请求信封。 */
export interface ClientRequest {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

/** 一元调用的响应信封。 */
export interface ServerResponse {
  type: 'server-response'
  rpcId: string
  result: RpcResult
}

/** 业务结果：成功带 value，失败带 error。 */
export type RpcResult =
  | { ok: true; value: unknown }
  | { ok: false; error: RpcError }

export interface RpcError {
  code: string
  message: string
  details?: Record<string, unknown>
}

/** 事件帧（SSE 下行的 ServerRequest）。 */
export interface ServerRequest {
  type: 'server-request'
  rpcId: string
  method: string
  payload: unknown
}

/** 客户端响应帧（POST /api/respond）。 */
export interface ClientResponse {
  type: 'client-response'
  rpcId: string
  result: RpcResult
}

/** 构造成功结果。 */
export function ok<T>(value: T): RpcResult {
  return { ok: true, value }
}

/** 构造失败结果。 */
export function err(code: string, message: string, details?: Record<string, unknown>): RpcResult {
  return { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } }
}

/** 把任意异常转成 RpcResult。 */
export function fromError(error: unknown): RpcResult {
  if (error instanceof RpcFailure) {
    return err(error.code, error.message, error.details)
  }
  const message = error instanceof Error ? error.message : String(error)
  // 框架的 RpcError 是「按 code 判别」的联合，每个分支的 details 形状固定；
  // 未预期的异常一律 internal + 空 details。
  return err('internal', message, {})
}

/** 业务失败（服务层抛出，由 RPC 层转成 err）。 */
export class RpcFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'RpcFailure'
  }
}

export function isClientRequest(value: unknown): value is ClientRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.type === 'client-request' &&
    typeof record.rpcId === 'string' &&
    typeof record.method === 'string'
  )
}
