/**
 * 多智能体编排（P4-14 / P5-1）。
 *
 * 简化版「角色轮转」：每个角色拿到任务 + 目前为止的对话记录，产出一段
 * 文本；所有角色按顺序轮转，直到某个角色输出 `[done]` / `DONE` 或达到
 * maxRounds。适合「研究员 → 实现者 → 审查员」这类协作。
 *
 * P5-1 增强：
 *   - 共享记忆：角色输出里的 `[memory] ...` 行会进入共享记忆，下一轮所有
 *     角色都能看到；
 *   - 结构化产物：`[artifact:name] {json}` 会被解析进 `artifacts`，供
 *     后续节点 / 调用方直接消费，而不是只能读自然语言；
 *   - 角色工具面：每个角色可以声明自己的 `tools` 子集（由调用方做能力
 *     交集后传给 runner）；
 *   - 预算：`budget.maxTokens` / `budget.maxCostUsd` 由 runner 传给子
 *     智能体，编排器累计消耗并在超限时停止。
 */
export interface OrchestrationRole {
  name: string
  prompt: string
  /** P5-1：该角色可用的工具面（子集）；undefined = 继承父会话。 */
  tools?: string[]
}

/** P5-1：编排预算（父能力继承；undefined = 不限）。 */
export interface OrchestrationBudget {
  maxTokens?: number
  maxCostUsd?: number
}

export interface OrchestrationArtifact {
  name: string
  value: unknown
  role: string
  round: number
}

export interface OrchestrationUsage {
  tokens: number
  cost: number
  maxTokens?: number
  maxCostUsd?: number
  exceeded: boolean
}

export interface OrchestrationResult {
  status: 'finished' | 'failed'
  rounds: number
  transcript: string
  steps: Array<{ round: number; role: string; text: string }>
  /** P5-1：结构化产物（`[artifact:name]`）。 */
  artifacts: Record<string, unknown>
  /** P5-1：共享记忆（`[memory]` 行）。 */
  memory: string[]
  /** P5-1：预算消耗。 */
  usage: OrchestrationUsage
  error?: string
}

export interface OrchestrationRunner {
  (input: {
    role: OrchestrationRole
    task: string
    transcript: string
    round: number
    /** P5-1：共享记忆快照。 */
    memory: string[]
    /** P5-1：预算上限（父能力继承）。 */
    budget?: OrchestrationBudget
  }): Promise<string | { text: string; tokens?: number; cost?: number }>
}

/** P4-14：编排回调（逐步 / 失败）。 */
export interface OrchestrationHooks {
  onStep?: (step: { round: number; role: string; text: string }) => void
  onFailure?: (failure: { round: number; role: string; error: string; attempt: number }) => void
  /** 单个角色失败时的重试次数（不含首次）。 */
  retryPerRole?: number
  /** P5-1：解析到结构化产物时回调。 */
  onArtifact?: (artifact: OrchestrationArtifact) => void
}

const ARTIFACT_LINE = /^\s*\[artifact:([A-Za-z0-9_-]+)\]\s*(.*)$/u
const MEMORY_LINE = /^\s*\[memory\]\s*(.+)$/u

/** 去掉 markdown 代码围栏（```json ... ```）。 */
function stripFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(trimmed)
  return (fenced === null ? trimmed : fenced[1]).trim()
}

/** 解析一段角色输出里的产物与记忆。 */
export function parseOrchestrationOutput(
  text: string,
  role: string,
  round: number,
): { artifacts: OrchestrationArtifact[]; memory: string[] } {
  const artifacts: OrchestrationArtifact[] = []
  const memory: string[] = []
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const memoryMatch = MEMORY_LINE.exec(line)
    if (memoryMatch !== null) {
      const value = (memoryMatch[1] ?? '').trim()
      if (value.length > 0) memory.push(value)
      continue
    }
    const artifactMatch = ARTIFACT_LINE.exec(line)
    if (artifactMatch === null) continue
    const name = artifactMatch[1] ?? ''
    const inline = (artifactMatch[2] ?? '').trim()
    let payload = inline
    if (payload.length === 0) {
      // 产物体在后续行：收集到空行 / 下一个标记 / 代码围栏结束。
      const body: string[] = []
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const next = lines[cursor] ?? ''
        if (next.trim().length === 0) break
        if (ARTIFACT_LINE.test(next) || MEMORY_LINE.test(next)) break
        body.push(next)
      }
      payload = body.join('\n')
      index += body.length
    }
    const raw = stripFence(payload)
    if (raw.length === 0) continue
    let value: unknown = raw
    try {
      value = JSON.parse(raw)
    } catch {
      /* 非 JSON：保留原始文本，调用方仍可读 */
    }
    artifacts.push({ name, value, role, round })
  }
  return { artifacts, memory }
}

export async function runOrchestration(input: {
  task: string
  roles: OrchestrationRole[]
  maxRounds?: number
  runner: OrchestrationRunner
  /** P5-1：预算上限（父能力继承）。 */
  budget?: OrchestrationBudget
  /**
   * C-3：回合取消信号。每轮每个角色开始前检查一次；取消时立即返回
   * `status: 'failed'` + `error: 'orchestration-aborted'`（不重试、不跑
   * 剩余角色），否则用户点「停止」后编排还会继续派子智能体。
   */
  signal?: AbortSignal
} & OrchestrationHooks): Promise<OrchestrationResult> {
  const task = String(input.task ?? '').trim()
  const roles = input.roles.filter((role) => role.name.trim().length > 0)
  if (task.length === 0) throw new Error('task is required')
  if (roles.length === 0) throw new Error('at least one role is required')
  const maxRounds = Math.max(1, Math.min(10, input.maxRounds ?? 3))
  const steps: OrchestrationResult['steps'] = []
  const transcript: string[] = [`# 任务\n${task}`]
  const attemptsPerRole = Math.max(1, (input.retryPerRole ?? 0) + 1)
  const artifacts: Record<string, unknown> = {}
  const memory: string[] = []
  const usage: OrchestrationUsage = {
    tokens: 0,
    cost: 0,
    ...(input.budget?.maxTokens === undefined ? {} : { maxTokens: input.budget.maxTokens }),
    ...(input.budget?.maxCostUsd === undefined ? {} : { maxCostUsd: input.budget.maxCostUsd }),
    exceeded: false,
  }

  const budgetExhausted = (): boolean => {
    if (usage.maxTokens !== undefined && usage.maxTokens > 0 && usage.tokens >= usage.maxTokens) return true
    if (usage.maxCostUsd !== undefined && usage.maxCostUsd > 0 && usage.cost >= usage.maxCostUsd) return true
    return false
  }

  for (let round = 1; round <= maxRounds; round += 1) {
    for (const role of roles) {
      // C-3：取消优先于预算判定——用户按了停止，就不要再派子智能体。
      if (input.signal?.aborted === true) {
        return {
          status: 'failed',
          rounds: round,
          transcript: transcript.join('\n\n'),
          steps,
          artifacts,
          memory,
          usage,
          error: 'orchestration-aborted',
        }
      }
      if (budgetExhausted()) {
        usage.exceeded = true
        return {
          status: 'failed',
          rounds: round,
          transcript: transcript.join('\n\n'),
          steps,
          artifacts,
          memory,
          usage,
          error: '编排预算已用尽',
        }
      }
      let text: string | undefined
      let lastError: string | undefined
      for (let attempt = 0; attempt < attemptsPerRole; attempt += 1) {
        try {
          const response = await input.runner({
            role,
            task,
            transcript: transcript.join('\n\n'),
            round,
            memory: [...memory],
            ...(input.budget === undefined ? {} : { budget: input.budget }),
          })
          if (typeof response === 'string') {
            text = response
          } else {
            text = response.text
            usage.tokens += Math.max(0, response.tokens ?? 0)
            usage.cost += Math.max(0, response.cost ?? 0)
          }
          lastError = undefined
          break
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error)
          input.onFailure?.({ round, role: role.name, error: lastError, attempt: attempt + 1 })
          if (attempt >= attemptsPerRole - 1) {
            return {
              status: 'failed',
              rounds: round,
              transcript: transcript.join('\n\n'),
              steps,
              artifacts,
              memory,
              usage,
              error: lastError,
            }
          }
        }
      }
      const trimmed = (text ?? '').trim()
      const step = { round, role: role.name, text: trimmed }
      steps.push(step)
      input.onStep?.(step)
      transcript.push(`## ${role.name}（第 ${round} 轮）\n${trimmed}`)
      // P5-1：产物 / 记忆进共享状态，下一轮所有角色可见。
      const parsed = parseOrchestrationOutput(trimmed, role.name, round)
      for (const artifact of parsed.artifacts) {
        artifacts[artifact.name] = artifact.value
        input.onArtifact?.(artifact)
      }
      for (const entry of parsed.memory) {
        if (!memory.includes(entry)) memory.push(entry)
      }
      if (memory.length > 0) {
        transcript.push(`# 共享记忆\n${memory.map((entry) => `- ${entry}`).join('\n')}`)
      }
      if (/\[done\]|\bDONE\b/u.test(trimmed)) {
        return {
          status: 'finished',
          rounds: round,
          transcript: transcript.join('\n\n'),
          steps,
          artifacts,
          memory,
          usage,
        }
      }
    }
  }
  // P5-1：单角色 / 最后一轮把预算用尽时，收尾也要判定为失败，
  // 否则会返回 finished 但 usage.exceeded 为 true 的矛盾状态。
  if (budgetExhausted()) {
    usage.exceeded = true
    return {
      status: 'failed',
      rounds: maxRounds,
      transcript: transcript.join('\n\n'),
      steps,
      artifacts,
      memory,
      usage,
      error: '编排预算已用尽',
    }
  }
  return {
    status: 'finished',
    rounds: maxRounds,
    transcript: transcript.join('\n\n'),
    steps,
    artifacts,
    memory,
    usage,
  }
}