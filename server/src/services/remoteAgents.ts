/**
 * 远程 A2A agent（P4-8）。
 *
 * 子代理原本只在本地进程内（`subagents.ts`）。这里补一条跨机器的路径：
 *
 *   - 客户端：`RemoteAgentService.runTask(agent, prompt)` 向远端
 *     `POST /api/agent.task` 发一次任务，拿回最终文本；
 *   - 服务端：`agent.task` RPC 建一个一次性会话、跑完、返回 `finalText`。
 *
 * 协议故意做小：一个方法、一个 JSON 体、一个 bearer token。不做流式、不做
 * 取消、不做进度——那些等真有跨机器编排需求时再加。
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
  /** 允许远端使用的工具名。 */
  tools?: string[]
  /** 解析 tokenRef → 明文 token（由 index.ts 注入 CredentialsService）。 */
  resolveToken?: (ref: string | undefined) => string | undefined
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
  const token = input.resolveToken?.(agent.tokenRef)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== undefined && token.length > 0) headers.authorization = `Bearer ${token}`
  try {
    const response = await fetch(`${agent.baseUrl}/api/agent.task`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        prompt,
        ...(input.context === undefined ? {} : { context: input.context }),
        ...(input.tools === undefined ? {} : { tools: input.tools }),
      }),
      signal: AbortSignal.timeout(agent.timeoutMs ?? 10 * 60_000),
    })
    const text = await response.text()
    if (!response.ok) {
      return { ok: false, agentId: input.agentId, error: `HTTP ${response.status}：${text.slice(0, 300)}`, durationMs: Date.now() - started }
    }
    const parsed = JSON.parse(text) as { result?: { sessionId?: string; text?: string; status?: string } }
    const result = parsed.result ?? {}
    if (result.status !== undefined && result.status !== 'completed') {
      return {
        ok: false,
        agentId: input.agentId,
        ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
        error: `远端任务未完成：${result.status}`,
        durationMs: Date.now() - started,
      }
    }
    return {
      ok: true,
      agentId: input.agentId,
      ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
      text: result.text ?? '',
      durationMs: Date.now() - started,
    }
  } catch (error) {
    return {
      ok: false,
      agentId: input.agentId,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    }
  }
}