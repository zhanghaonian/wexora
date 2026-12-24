import { checkExecutionGate } from './toolPermissions.js'
import type { LlmChunk, LlmExecutor, LlmMessage } from './sessions.js'
import type { PresetEvalRunner } from './presetGovernance.js'

/** 工具注册中心的最小接口，便于 eval runner 单元测试与生产装配复用。 */
export interface PresetEvalTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface PresetEvalToolRegistry {
  list(): PresetEvalTool[]
  run(name: string, args: Record<string, unknown>): Promise<{ content?: string; output?: unknown }>
}

export interface PresetEvalPresetConfig {
  tools?: {
    allow?: string[]
    deny?: string[]
    requireApproval?: string[]
  }
  limits?: {
    maxTurns?: number
  }
}

export interface PresetEvalGateResult {
  ok: boolean
  code?: string
  message?: string
}

export interface PresetEvalModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface PresetEvalRunnerOptions {
  configOf(presetId: string): PresetEvalPresetConfig | undefined
  promptOf(presetId: string): string | undefined
  executor: Pick<LlmExecutor, 'chatStream'>
  tools: PresetEvalToolRegistry
  selectModel(): PresetEvalModelSelection | undefined
  /** 测试注入；生产默认走 checkExecutionGate。 */
  gate?: (name: string, args: Record<string, unknown>) => PresetEvalGateResult
}

/**
 * P3-3：把预设 eval 接到真实工具循环。
 *
 * 与正式会话一致：模型可以多次发起工具调用，工具结果回灌后再继续；最多
 * 6 步，避免 eval 在坏模型上无限循环。预设的 allow / deny / requireApproval
 * 在这里全部生效：requireApproval 在无人值守 eval 中视为拒绝，并计入
 * `deniedTools`，因此工具拒绝率不再恒为 0。
 */
export function createPresetEvalRunner(options: PresetEvalRunnerOptions): PresetEvalRunner {
  return async ({ presetId, case: evalCase }) => {
    const selection = options.selectModel()
    if (selection === undefined) throw new Error('没有可用模型，无法运行 live eval')

    const system = options.promptOf(presetId) ?? ''
    const config = options.configOf(presetId)
    const allow = new Set(config?.tools?.allow ?? [])
    const deny = new Set(config?.tools?.deny ?? [])
    const approval = new Set(config?.tools?.requireApproval ?? [])
    const available = options.tools.list().filter((tool) => {
      if (deny.has(tool.name)) return false
      if (allow.size > 0 && !allow.has(tool.name)) return false
      return true
    })
    const maxSteps = Math.max(1, Math.min(6, config?.limits?.maxTurns ?? 4))
    const messages: LlmMessage[] = [
      ...(system.trim().length === 0 ? [] : [{ role: 'system', content: system }]),
      { role: 'user', content: evalCase.prompt },
    ]
    let text = ''
    let tokens = 0
    let costUsd = 0
    let toolCalls = 0
    const deniedTools: string[] = []

    for (let step = 0; step < maxSteps; step += 1) {
      let stepText = ''
      const calls: Array<{ id: string; name: string; arguments: string }> = []
      for await (const chunk of options.executor.chatStream({
        provider: selection.provider,
        model: selection.model,
        messages,
        ...(available.length > 0 ? { tools: available } : {}),
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      })) {
        if (chunk.type === 'text-delta') stepText += chunk.text
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
          calls.push({ id: chunk.block.id, name: chunk.block.name, arguments: chunk.block.arguments })
        }
        if (chunk.type === 'usage') {
          const usage = chunk.usage as Record<string, unknown>
          const output = usage.output_tokens ?? usage.completion_tokens ?? usage.outputTokens ?? usage.completionTokens
          if (typeof output === 'number' && Number.isFinite(output)) tokens += output
          if (typeof usage.cost === 'number' && Number.isFinite(usage.cost)) costUsd += usage.cost
        }
      }
      text = stepText
      if (calls.length === 0) break

      messages.push({
        role: 'assistant',
        content: stepText,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      })

      for (const call of calls) {
        toolCalls += 1
        let args: Record<string, unknown> = {}
        try {
          const parsed = JSON.parse(call.arguments || '{}') as unknown
          if (parsed !== null && typeof parsed === 'object') args = parsed as Record<string, unknown>
        } catch {
          /* 参数损坏：交给工具层报错 */
        }
        const blockedByPreset = deny.has(call.name)
          || (allow.size > 0 && !allow.has(call.name))
          || approval.has(call.name)
        const gate = blockedByPreset
          ? { ok: false as const, code: 'TOOL_DENIED_BY_PRESET' }
          : (options.gate?.(call.name, args)
            ?? checkExecutionGate(call.name, undefined, args, { requireApproval: [...approval] }))
        if (!gate.ok) {
          deniedTools.push(call.name)
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: `工具「${call.name}」在 eval 中被拒绝：${gate.code ?? 'TOOL_DENIED'}`,
          })
          continue
        }
        try {
          const result = await options.tools.run(call.name, args)
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: result.content ?? JSON.stringify(result.output ?? ''),
          })
        } catch (error) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: '工具执行失败：' + (error instanceof Error ? error.message : String(error)),
          })
        }
      }
    }

    return {
      text,
      ...(tokens === 0 ? {} : { tokens }),
      ...(costUsd === 0 ? {} : { costUsd }),
      ...(toolCalls === 0 ? {} : { toolCalls }),
      ...(deniedTools.length === 0 ? {} : { deniedTools }),
    }
  }
}