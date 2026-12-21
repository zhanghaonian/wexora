/**
 * 预览器的 RPC 通道（直连 `/api`）。
 *
 * 为什么不用框架的 `connection.rpc.call`：客户端对 ServerResponse 的
 * `error` 字段做 discriminated-union 校验，而 Wexora 自研后端的错误码
 * （如 `workspace-file-not-found`）不在该联合里。一旦校验失败，客户端会把
 * 整段 zod `invalid_union` JSON 当成错误信息抛出，预览面板就只显示一坨
 * 校验错误，看不到真正原因。预览器只需 HTTP 一元调用，直接 fetch 同一套
 * wire 契约（`{type:'client-request', rpcId, method, payload}`）即可拿到
 * 后端的 `{ok, value|error}` 原形状，错误文案后端自己给。
 */

interface RpcResult<T> {
  ok: boolean
  value?: T
  error?: { code: string; message: string; details?: Record<string, unknown> }
}

interface ServerResponse<T> {
  result?: RpcResult<T>
}

let seq = 0

/** 调用一个一元方法；失败抛出后端给出的 message（不含校验噪声）。 */
export async function callPreviewRpc<T>(
  method: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: `wexora-preview-${String(++seq)}`,
      method,
      payload,
    }),
    signal,
  })
  if (!response.ok) {
    throw new Error(`请求失败（HTTP ${response.status}）`)
  }
  const body = (await response.json()) as ServerResponse<T>
  const result = body.result
  if (result?.ok !== true) {
    throw new Error(result?.error?.message ?? '请求失败')
  }
  return result.value as T
}
