/**
 * 首问提示词预算收缩（P1-9）。
 *
 * 对齐 FastPlan 的 `prompt_budget`：首轮只注入最小必要的技能 / 工具信息，
 * 降低首字延迟；用户交互后再逐步展开。收缩策略按会话粘滞（首轮决定后
 * 不反复变），避免每轮抖。
 *
 * 注意：收缩的是**注入量**，不是能力。工具仍然可用，只是模型首轮看到的
 * 清单更短；需要时它可以通过 `list_dir` / `search_text` 自己发现。
 */

export interface FirstTurnBudgetInput {
  /** 技能提示片段（多行，每行一个技能）。 */
  skills: string
  /** 工具名清单。 */
  toolNames: readonly string[]
  /** 首轮保留的条数；默认 3。 */
  limit?: number
}

export interface FirstTurnBudgetOutput {
  skills: string
  toolNames: string[]
  /** 是否发生了收缩（日志 / 观测用）。 */
  shrunk: boolean
}

export function shrinkForFirstTurn(input: FirstTurnBudgetInput): FirstTurnBudgetOutput {
  const limit = Math.max(1, input.limit ?? 3)
  const skillLines = input.skills
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const keptSkills = skillLines.slice(0, limit)
  const keptTools = input.toolNames.slice(0, limit)
  return {
    skills: keptSkills.join('\n'),
    toolNames: keptTools,
    shrunk: keptSkills.length < skillLines.length || keptTools.length < input.toolNames.length,
  }
}
