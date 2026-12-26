/**
 * Plan 审批卡（可编辑 Markdown / 内联批注 / 执行模式）的后端共享状态与纯函数。
 *
 * 解决的问题：
 *   1. `plan_mode` 通过 `questionService.ask` 弹卡后按 proposalId 找回提案
 *      （`bindPlanReviewQuestion` 把同步产生的 question rpcId 与提案绑定）；
 *   2. 卡片在 `matched.respond` 之前调用 `plan.reviewSave` 保存用户改过的 Markdown、
 *      解析新的执行条目并暂存执行模式，工具醒来后消费这份暂存决策；
 *   3. 「逐步审阅执行」的硬门禁：每完成一个条目后，本回合后续写/执行工具被拦截，
 *      新用户回合开始（`onTurnStart`）时重置计数；同时跳过回合末自动补完剩余条目
 *      与自动 nudge 续跑，保证模型真的停下来等用户确认。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { PlanExecutionMode } from './plans.js'
import { permissionOf } from './toolPermissions.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export const PLAN_EXECUTION_MODES: readonly PlanExecutionMode[] = ['auto', 'stepwise', 'goal']

export interface PlanReviewAnnotation {
  line: number
  excerpt: string
  text: string
}

interface PlanReviewDraftMeta {
  mode: PlanExecutionMode
  maxGoalRounds?: number
}

const questionToProposal = new Map<string, string>()
const proposalMeta = new Map<string, PlanReviewDraftMeta>()
const stepwiseState = new Map<string, { proposalId: string; stepsDoneThisTurn: number }>()

export function isPlanExecutionMode(value: unknown): value is PlanExecutionMode {
  return typeof value === 'string' && (PLAN_EXECUTION_MODES as readonly string[]).includes(value)
}

export function bindPlanReviewQuestion(rpcId: string, proposalId: string): void {
  questionToProposal.set(rpcId, proposalId)
}

export function proposalIdForQuestion(rpcId: string | undefined): string | undefined {
  if (rpcId === undefined || rpcId.length === 0) return undefined
  return questionToProposal.get(rpcId)
}

export function setPlanReviewMeta(proposalId: string, meta: PlanReviewDraftMeta): void {
  proposalMeta.set(proposalId, meta)
}

export function peekPlanReviewMeta(proposalId: string): PlanReviewDraftMeta | undefined {
  return proposalMeta.get(proposalId)
}

export function consumePlanReviewMeta(proposalId: string): PlanReviewDraftMeta | undefined {
  const found = proposalMeta.get(proposalId)
  proposalMeta.delete(proposalId)
  return found
}

// ------------------------------------------------------------------ Markdown 与批注纯函数

export function formatPlanMarkdown(
  title: string,
  summary: string,
  items: ReadonlyArray<{ content: string; note?: string }>,
): string {
  const lines: string[] = [`# ${title.trim()}`]
  if (summary.trim().length > 0) lines.push('', summary.trim())
  lines.push('', '## 执行步骤', '')
  items.forEach((item, index) => {
    lines.push(`${index + 1}. ${item.content.trim()}`)
    if (typeof item.note === 'string' && item.note.trim().length > 0) {
      lines.push(`   - ${item.note.trim()}`)
    }
  })
  return lines.join('\n')
}

/**
 * 从用户编辑后的 Markdown 提取有序/无序列表步骤（含 `- [ ]` 任务项）。
 * 缩进的二级子条目（如步骤说明 note）归到最近的顶级步骤，避免误当成独立任务。
 */
export function itemsFromPlanMarkdown(
  markdown: string,
  fallback: ReadonlyArray<{ content: string; note?: string }>,
): Array<{ content: string; status: 'pending'; note?: string }> {
  const result: Array<{ content: string; status: 'pending'; note?: string }> = []
  let inFence = false
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmedStart = rawLine.trim()
    if (/^```/.test(trimmedStart) || /^~~~/.test(trimmedStart)) {
      inFence = !inFence
      continue
    }
    if (inFence || trimmedStart.length === 0) continue
    const rawIndent = rawLine.length - rawLine.replace(/^\s*/, '').length
    if (rawIndent >= 3 && result.length > 0 && !trimmedStart.startsWith('#')) {
      const plain = trimmedStart.replace(/^(?:[-*]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s+/, '').trim()
      if (plain.length > 0) {
        const prev = result[result.length - 1]!
        prev.note = prev.note === undefined ? plain : `${prev.note}；${plain}`
      }
      continue
    }
    const indent = rawLine.length - rawLine.replace(/^\s*/, '').length
    const match = rawLine.match(/^(?:\s*)(?:\d+[.)]|[-*])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/)
    if (match === null) continue
    const content = match[1]!.trim()
    if (content.length === 0) continue
    if (indent >= 3 && result.length > 0) {
      const prev = result[result.length - 1]!
      prev.note = prev.note === undefined ? content : `${prev.note}；${content}`
      continue
    }
    result.push({ content, status: 'pending' })
    continue
  }
  if (result.length === 0) {
    return fallback.map((item) => ({
      content: item.content,
      status: 'pending' as const,
      ...(item.note === undefined ? {} : { note: item.note }),
    }))
  }
  return result
}

/** 非空非围栏分隔的文本行（1-based 原始行号），供「逐行批注」视图展示。 */
export function commentableLines(markdown: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = []
  markdown.split(/\r?\n/).forEach((text, idx) => {
    if (text.trim().length > 0) out.push({ line: idx + 1, text: text.trim() })
  })
  return out
}

/** 把行级批注 + 补充说明 + （可选）已编辑稿整理成 `custom` 回执文本（selected 为空数组以符合协议）。 */
export function buildRevisionFeedback(input: {
  annotations: ReadonlyArray<PlanReviewAnnotation>
  extraNote: string
  markdown?: string
  originalMarkdown?: string
}): string {
  const parts: string[] = ['我希望先修订这份计划，暂不批准执行。请根据以下意见修改：']
  if (input.annotations.length > 0) {
    parts.push('', '【行级批注】')
    for (const item of input.annotations) {
      const excerpt = item.excerpt.trim().slice(0, 80)
      parts.push(`- 第 ${item.line} 行${excerpt.length > 0 ? `「${excerpt}」` : ''}：${item.text.trim()}`)
    }
  }
  if (input.extraNote.trim().length > 0) {
    parts.push('', '【补充意见】', input.extraNote.trim())
  }
  const md = input.markdown ?? ''
  if (md.trim().length > 0 && (input.originalMarkdown === undefined || md.trim() !== input.originalMarkdown.trim())) {
    parts.push('', '【我修改后的计划稿（可参考）】', md.trim())
  }
  return parts.join('\n')
}

// ------------------------------------------------------------------ 保存计划 Markdown 到工作区

export function savePlanMarkdownFile(cwd: string | undefined, proposalId: string, markdown: string): string | undefined {
  if (cwd === undefined || cwd.trim().length === 0) return undefined
  const dir = path.join(cwd, '.wexora', 'plans')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, `${proposalId}.md`)
    safeAtomicWriteFileSync(target, markdown.endsWith('\n') ? markdown : `${markdown}\n`, 'plan-review-md')
    return target
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ 逐步执行模式门禁

export function activatePlanExecutionMode(sessionId: string, proposalId: string, mode: PlanExecutionMode): void {
  if (mode === 'stepwise') {
    stepwiseState.set(sessionId, { proposalId, stepsDoneThisTurn: 0 })
  } else {
    stepwiseState.delete(sessionId)
  }
}

export function clearPlanExecutionMode(sessionId: string): void {
  stepwiseState.delete(sessionId)
}

export function resetPlanStepTurn(sessionId: string): void {
  const state = stepwiseState.get(sessionId)
  if (state !== undefined) state.stepsDoneThisTurn = 0
}

export function recordPlanStepCompleted(sessionId: string): void {
  const state = stepwiseState.get(sessionId)
  if (state !== undefined) state.stepsDoneThisTurn += 1
}

export function shouldYieldPlanTurn(sessionId: string): boolean {
  return stepwiseState.has(sessionId)
}

/**
 * 逐步模式下拦截「本回合已完成 ≥1 步后」继续调用写/执行工具。
 * 只读、提问、plan_update / goal / plan_mode 等收尾工具一律放行。
 */
export function checkPlanStepwiseToolGate(
  sessionId: string,
  toolName: string,
): { code: string; message: string; content: string } | undefined {
  const state = stepwiseState.get(sessionId)
  if (state === undefined || state.stepsDoneThisTurn < 1) return undefined
  const category = permissionOf(toolName)?.category
  if (category !== 'write' && category !== 'exec') return undefined
  return {
    code: 'PLAN_STEP_PAUSE',
    message: `逐步执行门禁：本回合已完成 ${state.stepsDoneThisTurn} 个计划步骤`,
    content:
      `【逐步审阅执行模式】本回合已完成 ${state.stepsDoneThisTurn} 个计划步骤，工具「${toolName}」被逐步门禁拦截。\n` +
      '请先确认上一步已用 plan_update 标为 completed，然后向用户汇报本步改动与结果、结束本轮，等用户回复确认后再继续下一步。不要绕过门禁重试同类写/执行工具。',
  }
}

// ------------------------------------------------------------------ Goal 循环目标建立

interface GoalLifecycleLike {
  projection: (sessionId: string) => { goal: { id: string; revision: number; phase: string } } | null
  clear: (sessionId: string, ref: { id: string; revision: number }) => unknown
  create: (sessionId: string, objective: string, maxGoalRounds?: number) => { ref: { id: string; revision: number } }
}

export const DEFAULT_PLAN_GOAL_ROUNDS = 20

export function ensureGoalForPlan(
  goals: GoalLifecycleLike,
  sessionId: string,
  proposal: { title: string; summary?: string },
  maxGoalRounds?: number,
): { rounds: number; replaced: boolean } {
  const existing = goals.projection(sessionId)
  let replaced = false
  if (existing !== null && existing.goal.phase !== 'complete') {
    goals.clear(sessionId, { id: existing.goal.id, revision: existing.goal.revision })
    replaced = true
  }
  const rounds =
    maxGoalRounds !== undefined && Number.isFinite(maxGoalRounds) && maxGoalRounds > 0
      ? Math.min(256, Math.floor(maxGoalRounds))
      : DEFAULT_PLAN_GOAL_ROUNDS
  const summaryText = (proposal.summary ?? '').trim()
  const objective =
    `完成已批准计划「${proposal.title}」：` +
    `${summaryText.length > 0 ? `${summaryText.slice(0, 300)}；` : ''}` +
    '逐项执行剩余计划步骤并调用 plan_update 标记 completed，全部完成并验证后调用 goal(action=\'complete\')。'
  goals.create(sessionId, objective, rounds)
  return { rounds, replaced }
}
