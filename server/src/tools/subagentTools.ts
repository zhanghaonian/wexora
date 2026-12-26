/**
 * G-8：模型侧子智能体工具（subagent spawn / fork、send_message、list_agents）。
 *
 * 与既有 `task` 工具的关系：
 *   - `task` 一次派一个命名任务（支持模板 / worktree / 远程）；
 *   - `subagent` 对齐 DSH `dsh-tool-subagent` 的语义：`mode: 'spawn' | 'fork'`，
 *     fork 会带上父会话「已完成回合」的文本上下文前缀（由 `sessions.forkContextOf`
 *     提供，只含已定稿的 user/assistant 文本，绝不携带未闭合的 tool_calls），
 *     并继承父会话的 planMode 状态；
 *   - `send_message` / `list_agents` 复用 `SubagentService.send` / `listDescendants`
 *     既有的 `requireDescendant` 所有权校验，模型只能操作当前会话自己的后代。
 */
import type { SubagentService } from '../services/subagents.js'
import type { SessionService } from '../services/sessions.js'
import {
  currentToolSession,
  currentToolSignal,
  getAgentDepth,
  isPlanMode,
} from '../services/toolPermissions.js'
import type { ToolDefinition, ToolRegistry } from './registry.js'

export interface SubagentModelToolDeps {
  subagents: SubagentService
  sessions: SessionService
  maxDepth: () => number
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function subagentModelToolDefinitions(deps: SubagentModelToolDeps): ToolDefinition[] {
  const { subagents, sessions, maxDepth } = deps
  return [
    {
      name: 'subagent',
      description:
        '模型自主派生子智能体。mode=spawn（默认）开新上下文；mode=fork 继承当前会话已完成轮次的上下文前缀与计划状态。支持预算上限（maxTokens / maxCostUsd）与 background 后台运行。',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '交给子智能体的任务说明' },
          mode: { type: 'string', enum: ['spawn', 'fork'], description: 'spawn = 空对话；fork = 继承父会话已完成回合' },
          tools: { type: 'array', items: { type: 'string' }, description: '可选：子智能体工具白名单' },
          maxTokens: { type: 'integer', minimum: 1, description: '可选：输出 token 配额' },
          maxCostUsd: { type: 'number', minimum: 0.0001, description: '可选：成本配额（美元）' },
          timeout: { type: 'integer', minimum: 5, maximum: 3600, description: '可选：超时秒数（默认 600）' },
          background: { type: 'boolean', description: 'true = 后台立即返回 childSessionId（用 send_message / list_agents 跟进）；默认 false 等待结果' },
        },
        required: ['prompt'],
      },
      run: async (args) => {
        const parentSessionId = currentToolSession()
        if (parentSessionId === undefined) {
          return { content: 'subagent 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
        }
        const depth = getAgentDepth(parentSessionId)
        const limit = maxDepth()
        if (depth >= limit) {
          return {
            content: `已达到子智能体嵌套深度上限（${limit} 层），请在当前会话直接完成任务。`,
            isError: true,
            error: { code: 'TASK_DEPTH_LIMIT', message: `depth ${depth} >= ${limit}` },
          }
        }
        const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
        if (prompt.length === 0) {
          return { content: 'subagent 需要非空 prompt', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'prompt required' } }
        }
        const mode = args.mode === 'fork' ? 'fork' : 'spawn'
        const context = mode === 'fork' ? sessions.forkContextOf(parentSessionId, 24_000) : undefined
        const requestedTools = Array.isArray(args.tools)
          ? args.tools.filter((item): item is string => typeof item === 'string')
          : undefined
        const parentTools = sessions.toolAllowlistOf(parentSessionId)
        const toolAllowlist =
          requestedTools === undefined
            ? parentTools
            : parentTools === undefined
              ? requestedTools
              : requestedTools.filter((tool) => parentTools.includes(tool))

        const childSessionId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const signal = currentToolSignal()
        const runOptions = {
          childSessionId,
          depth: depth + 1,
          ...(context !== undefined && context.length > 0 ? { context, contextChars: 24_000 } : {}),
          planMode: mode === 'fork' ? isPlanMode(parentSessionId) : undefined,
          ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
          ...(num(args.maxTokens) !== undefined ? { maxTokens: num(args.maxTokens) } : {}),
          ...(num(args.maxCostUsd) !== undefined ? { maxCostUsd: num(args.maxCostUsd) } : {}),
          timeoutMs: (num(args.timeout) ?? 600) * 1000,
          ...(signal !== undefined ? { signal } : {}),
          selection: sessions.currentSelection(parentSessionId),
        }

        if (args.background === true) {
          void subagents.runAndWait(parentSessionId, prompt, runOptions).catch((error: unknown) => {
            console.error(`[wexora-server] 后台 subagent(${childSessionId}) 失败：`, error)
          })
          return {
            content: `已在后台启动子智能体（${childSessionId}），完成后会回报结果。可用 send_message 追加指令、list_agents 查看状态。`,
            output: { background: true, childSessionId, mode, status: 'running' },
          }
        }

        const result = await subagents.runAndWait(parentSessionId, prompt, runOptions)
        const isError = result.status === 'error'
        return {
          content: result.text || (result.status === 'aborted' ? '子智能体已取消' : '子智能体未产出文本'),
          ...(isError ? { isError: true, error: { code: 'SUBAGENT_FAILED', message: result.text || 'subagent failed' } } : {}),
          output: {
            childSessionId: result.childSessionId || childSessionId,
            mode,
            status: result.status,
            tokens: result.tokens,
            cost: result.cost,
            budget: result.budget,
          },
        }
      },
    },
    {
      name: 'send_message',
      description: '向当前会话已派生出的子智能体追加一条消息（不能给其他父会话的子智能体发消息）。',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: '子智能体的 childSessionId' },
          content: { type: 'string', description: '要发送的指令 / 追问内容' },
        },
        required: ['agent', 'content'],
      },
      run: async (args) => {
        const parentSessionId = currentToolSession()
        if (parentSessionId === undefined) {
          return { content: 'send_message 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
        }
        const target = typeof args.agent === 'string' && args.agent.trim().length > 0
          ? args.agent.trim()
          : typeof args.childSessionId === 'string'
            ? args.childSessionId
            : ''
        const content = typeof args.content === 'string' ? args.content.trim() : ''
        if (target.length === 0 || content.length === 0) {
          return { content: 'send_message 需要 agent 与 content', isError: true, error: { code: 'INVALID_TOOL_ARGS', message: 'agent/content required' } }
        }
        try {
          const sent = subagents.send(parentSessionId, target, content)
          return { content: `消息已送达子智能体 ${target}（messageId: ${sent.messageId}）`, output: { sent: true, ...sent } }
        } catch (error) {
          const code = (error as { code?: string } | undefined)?.code ?? 'SUBAGENT_SEND_FAILED'
          return { content: error instanceof Error ? error.message : String(error), isError: true, error: { code, message: String(error) } }
        }
      },
    },
    {
      name: 'list_agents',
      description: '列出当前会话的全部后代子智能体（childSessionId、层级、状态、标签、token / 成本用量）。',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        const parentSessionId = currentToolSession()
        if (parentSessionId === undefined) {
          return { content: 'list_agents 需要所属会话', isError: true, error: { code: 'NO_SESSION', message: 'no session' } }
        }
        try {
          const { entries } = subagents.listDescendants(parentSessionId)
          const enriched = entries.map((entry) => ({
            ...entry,
            tokens: sessions.tokenUsageOf(entry.childSessionId),
            cost: sessions.costUsageOf(entry.childSessionId),
          }))
          return {
            content: enriched.length === 0 ? '当前会话还没有子智能体。' : enriched.map((e) => `${e.childSessionId} [${e.status}, depth=${e.depth}] ${e.label}`).join('\n'),
            output: { entries: enriched },
          }
        } catch (error) {
          const code = (error as { code?: string } | undefined)?.code ?? 'LIST_AGENTS_FAILED'
          return { content: error instanceof Error ? error.message : String(error), isError: true, error: { code, message: String(error) } }
        }
      },
    },
  ]
}

export function registerSubagentModelTools(registry: ToolRegistry, deps: SubagentModelToolDeps): void {
  for (const definition of subagentModelToolDefinitions(deps)) {
    registry.register(definition, { overwrite: true })
  }
}
