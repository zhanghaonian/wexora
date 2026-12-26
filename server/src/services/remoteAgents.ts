/**
 * 远程 A2A agent（P4-8）。
 *
 * 子代理原本只在本地进程内（`subagents.ts`）。这里补一条跨机器的路径：
 *
 *   - 客户端：`runRemoteTask(agent, prompt)` 向远端 `POST /api/agent.task`
 *     发一次 **ClientRequest 信封**，拿回 `RpcResult.value`；
 *   - 服务端：`agent.task` RPC 建一个一次性会话、跑完、返回 `finalText`，
 *     并在 `finally` 里把会话删掉。
 *
 * 协议故意做小：一个方法、一个信封、一个 bearer token。不做流式、不做
 * 取消、不做进度——那些等真有跨机器编排需求时再加。
 *
 * C-1：信封不是可选的。`server.ts` 的 unary 路由对非信封 body 一律回
 * **HTTP 200** + `result:{ok:false,error:{code:'bad-request'}}`，所以客户端
 * 必须按 `RpcResult` 解析响应：HTTP 200 只代表传输层成功，业务成败看
 * `result.ok`。历史上这里只判 HTTP 层状态码，于是「HTTP 200 + bad-request」
 * 被当成成功，`text` 取到 `undefined` → 静默返回 `{ok:true, text:''}`。
 *
 * 安全：远端地址必须显式配置（不做自动发现），token 走 `credentials` 域，
 * 不落明文。
 */
import { randomUUID } from 'node:crypto'

export interface RemoteAgentConfig {
  id: string
  name: string
  /** 远端 Wexora 的基址，例如 `https://agent.example.com`。 */
  baseUrl: string
  /** 凭据 ref（`credentials` 域），不是明文 token。 */
  tokenRef?: string
  /** 超时（毫秒）。 */
  timeoutMs?: number
}

export interface RemoteTaskResult {
  ok: boolean
  agentId: string
  sessionId?: string
  text?: string
  error?: string
  durationMs: number
}

/** 远端 agent 注册表（内存态；持久化由 methods/tools.ts 负责）。 */
let agents: RemoteAgentConfig[] = []

export function listRemoteAgents(): RemoteAgentConfig[] {
  return agents.map((item) => ({ ...item }))
}

export function setRemoteAgents(next: readonly RemoteAgentConfig[]): RemoteAgentConfig[] {
  agents = next
    .filter((item) => item !== null && typeof item === 'object')
    .map((item) => ({
      id: String(item.id ?? `remote-${randomUUID().slice(0, 8)}`),
      name: String(item.name ?? item.id ?? 'remote'),
      baseUrl: String(item.baseUrl ?? '').replace(/\/+$/, ''),
      ...(typeof item.tokenRef === 'string' && item.tokenRef.length > 0 ? { tokenRef: item.tokenRef } : {}),
      ...(typeof item.timeoutMs === 'number' && item.timeoutMs > 0 ? { timeoutMs: item.timeoutMs } : {}),
    }))
    .filter((item) => item.baseUrl.length > 0)
  return listRemoteAgents()
}

export function serializeRemoteAgents(): string {
  return JSON.stringify({ agents }, null, 2)
}

export function restoreRemoteAgents(raw: string): void {
  try {
    const parsed = JSON.parse(raw) as { agents?: unknown }
    if (Array.isArray(parsed.agents)) {
      setRemoteAgents(parsed.agents as RemoteAgentConfig[])
    }
  } catch {
    agents = []
  }
}

export interface RemoteTaskInput {
  agentId: string
  prompt: string
  /** 附带上下文（父会话的摘要 / 相关文件）。 */
  context?: string
  /** 允许远端使用的工具名（服务端据此设子会话工具白名单）。 */
  tools?: string[]
  /** 解析 tokenRef → 明文 token（由 index.ts 注入 CredentialsService）。 */
  resolveToken?: (ref: string | undefined) => string | undefined
  /** 预算继承：远端回合的 token / 成本上限（服务端 `sessions.setBudget`）。 */
  budget?: { budgetTokens?: number; budgetCost?: number }
  /**
   * 幂等键。同一 requestId 的重复投递由服务端回放首次结果，不再建第二个
   * 会话——网络重试（fetch 超时后重发）不会产生幽灵会话。
   */
  requestId?: string
}

export interface RemoteTaskResult {
  ok: boolean
  agentId: string
  sessionId?: string
  /** 本次使用的幂等键（失败也回，便于排查 / 重试复用）。 */
  requestId?: string
  text?: string
  error?: string
  durationMs: number
}

/** 远端 RPC 结果（`server/src/rpc/protocol.ts` 的 `RpcResult`，只做结构解析）。 */
interface RemoteRpcResult {
  ok?: unknown
  value?: { sessionId?: unknown; status?: unknown; text?: unknown; replayed?: unknown } | null
  error?: { code?: unknown; message?: unknown }
}

function describeRpcError(result: RemoteRpcResult): string {
  const code = typeof result.error?.code === 'string' ? result.error.code : 'remote-error'
  const message = typeof result.error?.message === 'string' ? result.error.message : '远端任务失败'
  return `${code}: ${message}`
}

/** 向远端 agent 派发一次任务。 */
export async function runRemoteTask(input: RemoteTaskInput): Promise<RemoteTaskResult> {
  const started = Date.now()
  const agent = agents.find((item) => item.id === input.agentId)
  if (agent === undefined) {
    return { ok: false, agentId: input.agentId, error: `未配置的远程 agent：${input.agentId}`, durationMs: 0 }
  }
  const prompt = String(input.prompt ?? '').trim()
  if (prompt.length === 0) {
    return { ok: false, agentId: input.agentId, error: 'prompt 不能为空', durationMs: 0 }
  }
  // C-1：rpcId 与幂等键取同一个值。调用方想重试时复用同一个 requestId，
  // 远端就能回放首次结果，而不是再建一个会话。
  const requestId = typeof input.requestId === 'string' && input.requestId.trim().length > 0
    ? input.requestId.trim()
    : randomUUID()
  const budgetTokens = typeof input.budget?.budgetTokens === 'number' ? input.budget.budgetTokens : undefined
  const budgetCost = typeof input.budget?.budgetCost === 'number' ? input.budget.budgetCost : undefined
  const token = input.resolveToken?.(agent.tokenRef)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== undefined && token.length > 0) headers.authorization = `Bearer ${token}`
  try {
    const response = await fetch(`${agent.baseUrl}/api/agent.task`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'client-request',
        rpcId: requestId,
        method: 'agent.task',
        payload: {
          prompt,
          requestId,
          ...(input.context === undefined ? {} : { context: input.context }),
          ...(input.tools === undefined ? {} : { tools: input.tools }),
          ...(budgetTokens === undefined && budgetCost === undefined
            ? {}
            : {
                budget: {
                  ...(budgetTokens === undefined ? {} : { budgetTokens }),
                  ...(budgetCost === undefined ? {} : { budgetCost }),
                },
              }),
        },
      }),
      signal: AbortSignal.timeout(agent.timeoutMs ?? 10 * 60_000),
    })
    const text = await response.text()
    if (!response.ok) {
      return { ok: false, agentId: input.agentId, requestId, error: `HTTP ${response.status}：${text.slice(0, 300)}`, durationMs: Date.now() - started }
    }
    let parsed: { result?: RemoteRpcResult }
    try {
      parsed = JSON.parse(text) as { result?: RemoteRpcResult }
    } catch {
      return {
        ok: false,
        agentId: input.agentId,
        requestId,
        error: `远端响应不是合法 JSON：${text.slice(0, 200)}`,
        durationMs: Date.now() - started,
      }
    }
    const result = parsed.result
    // 缺 `result.ok` 就是协议不匹配（旧服务端 / 裸 body 回执）。这种情况
    // 绝不能当成成功——这正是 C-1 要修的静默假成功。
    if (typeof result !== 'object' || result === null || typeof result.ok !== 'boolean') {
      return {
        ok: false,
        agentId: input.agentId,
        requestId,
        error: `远端响应缺少 result.ok（协议不匹配）：${text.slice(0, 200)}`,
        durationMs: Date.now() - started,
      }
    }
    if (result.ok === false) {
      return { ok: false, agentId: input.agentId, requestId, error: describeRpcError(result), durationMs: Date.now() - started }
    }
    const value = (result.value ?? {}) as { sessionId?: unknown; status?: unknown; text?: unknown; replayed?: unknown }
    const status = typeof value.status === 'string' ? value.status : undefined
    const sessionId = typeof value.sessionId === 'string' ? value.sessionId : undefined
    if (status !== undefined && status !== 'completed') {
      return {
        ok: false,
        agentId: input.agentId,
        requestId,
        ...(sessionId === undefined ? {} : { sessionId }),
        error: `远端任务未完成：${status}`,
        durationMs: Date.now() - started,
      }
    }
    return {
      ok: true,
      agentId: input.agentId,
      requestId,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(value.replayed === true ? { replayed: true } : {}),
      text: typeof value.text === 'string' ? value.text : '',
      durationMs: Date.now() - started,
    }
  } catch (error) {
    return {
      ok: false,
      agentId: input.agentId,
      requestId,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    }
  }
}