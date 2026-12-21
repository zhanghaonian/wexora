/**
 * 多智能体编排（P4-14）。
 *
 * 简化版「角色轮转」：每个角色拿到任务 + 目前为止的对话记录，产出一段
 * 文本；所有角色按顺序轮转，直到某个角色输出 `[done]` / `DONE` 或达到
 * maxRounds。适合「研究员 → 实现者 → 审查员」这类协作。
 */
export interface OrchestrationRole {
  name: string
  prompt: string
}

export interface OrchestrationResult {
  status: 'finished' | 'failed'
  rounds: number
  transcript: string
  steps: Array<{ round: number; role: string; text: string }>
  error?: string
}

export interface OrchestrationRunner {
  (input: { role: OrchestrationRole; task: string; transcript: string; round: number }): Promise<string>
}

export async function runOrchestration(input: {
  task: string
  roles: OrchestrationRole[]
  maxRounds?: number
  runner: OrchestrationRunner
}): Promise<OrchestrationResult> {
  const task = String(input.task ?? '').trim()
  const roles = input.roles.filter((role) => role.name.trim().length > 0)
  if (task.length === 0) throw new Error('task is required')
  if (roles.length === 0) throw new Error('at least one role is required')
  const maxRounds = Math.max(1, Math.min(10, input.maxRounds ?? 3))
  const steps: OrchestrationResult['steps'] = []
  const transcript: string[] = [`# 任务\n${task}`]
  for (let round = 1; round <= maxRounds; round += 1) {
    for (const role of roles) {
      let text: string
      try {
        text = await input.runner({
          role,
          task,
          transcript: transcript.join('\n\n'),
          round,
        })
      } catch (error) {
        return {
          status: 'failed',
          rounds: round,
          transcript: transcript.join('\n\n'),
          steps,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      const trimmed = text.trim()
      steps.push({ round, role: role.name, text: trimmed })
      transcript.push(`## ${role.name}（第 ${round} 轮）\n${trimmed}`)
      if (/\[done\]|\bDONE\b/u.test(trimmed)) {
        return { status: 'finished', rounds: round, transcript: transcript.join('\n\n'), steps }
      }
    }
  }
  return { status: 'finished', rounds: maxRounds, transcript: transcript.join('\n\n'), steps }
}
