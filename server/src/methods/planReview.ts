/**
 * Plan 审批卡（自定义 RPC，不走严格客户端 UNARY schema）：
 *   - `plan.reviewContext`：按卡片 question rpcId 定位对应的 pending 提案，返回最新
 *      Markdown（优先用户已编辑版本）、条目列表与已暂存的执行模式；
 *   - `plan.reviewSave`：批准前把用户改过的 Markdown 解析成条目写回提案、暂存执行
 *     模式（auto / stepwise / goal），并把 Markdown 落盘到工作区 `.wexora/plans/<id>.md`。
 *
 * 错误码只用 `bad-request` + `{ issues: [...] }`，避免客户端 `rpcErrorSchema` 校验失败。
 */
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'
import type { PlanService } from '../services/plans.js'
import {
  DEFAULT_PLAN_GOAL_ROUNDS,
  formatPlanMarkdown,
  isPlanExecutionMode,
  itemsFromPlanMarkdown,
  peekPlanReviewMeta,
  proposalIdForQuestion,
  savePlanMarkdownFile,
  setPlanReviewMeta,
} from '../services/planReviewStore.js'

export interface PlanReviewMethodDeps {
  plans: PlanService
  sessions: { cwdOf: (sessionId: string) => string | undefined }
}

function badRequest(message: string): RpcFailure {
  return new RpcFailure('bad-request', message, { issues: [message] })
}

export function registerPlanReviewMethods(deps: PlanReviewMethodDeps): void {
  const { plans, sessions } = deps

  registerMethods({
    'plan.reviewContext': async (payload) => {
      const sessionId = String((payload as { sessionId?: unknown } | null)?.sessionId ?? '').trim()
      if (sessionId.length === 0) throw badRequest('sessionId is required')
      const rpcId = typeof (payload as { rpcId?: unknown } | null)?.rpcId === 'string'
        ? ((payload as { rpcId: string }).rpcId)
        : undefined
      const boundId = proposalIdForQuestion(rpcId)
      let proposal = boundId !== undefined ? (() => { try { return plans.get(sessionId, boundId) } catch { return undefined } })() : undefined
      if (proposal === undefined) {
        const latest = plans.projection(sessionId)?.proposal
        if (latest !== undefined && latest.status === 'pending') proposal = plans.get(sessionId, latest.id)
      }
      if (proposal === undefined) return { found: false as const }
      const meta = peekPlanReviewMeta(proposal.id)
      const markdown = proposal.markdown ?? formatPlanMarkdown(proposal.title, proposal.summary, proposal.items)
      return {
        found: true as const,
        proposal,
        items: proposal.items,
        markdown,
        mode: meta?.mode ?? 'auto',
        maxGoalRounds: meta?.maxGoalRounds ?? DEFAULT_PLAN_GOAL_ROUNDS,
      }
    },

    'plan.reviewSave': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const sessionId = String(record.sessionId ?? '').trim()
      const proposalId = String(record.proposalId ?? '').trim()
      const markdown = typeof record.markdown === 'string' ? record.markdown.trim() : ''
      if (sessionId.length === 0) throw badRequest('sessionId is required')
      if (proposalId.length === 0) throw badRequest('proposalId is required')
      if (markdown.length === 0) throw badRequest('计划 Markdown 不能为空，请保留至少一个步骤')

      let existing
      try {
        existing = plans.get(sessionId, proposalId)
      } catch {
        throw badRequest('未找到对应的计划提案（可能已批准或被清理），请刷新后重试')
      }
      if (existing.status !== 'pending') {
        throw badRequest(`计划已处于 ${existing.status} 状态，不能再修改草稿`)
      }

      const requestedMode = record.mode ?? peekPlanReviewMeta(proposalId)?.mode ?? 'auto'
      if (!isPlanExecutionMode(requestedMode)) {
        throw badRequest('mode must be one of auto, stepwise, goal')
      }
      const rawRounds = record.maxGoalRounds
      const maxGoalRounds =
        typeof rawRounds === 'number' && Number.isFinite(rawRounds) && rawRounds > 0
          ? Math.min(256, Math.floor(rawRounds))
          : peekPlanReviewMeta(proposalId)?.maxGoalRounds ?? DEFAULT_PLAN_GOAL_ROUNDS

      const nextItems = itemsFromPlanMarkdown(markdown, existing.items)
      plans.replaceItems(sessionId, proposalId, nextItems)
      const updated = plans.updateDraftMeta(sessionId, proposalId, { markdown }).proposal
      setPlanReviewMeta(proposalId, { mode: requestedMode, maxGoalRounds })
      const savedFile = savePlanMarkdownFile(sessions.cwdOf(sessionId), proposalId, markdown)
      return {
        proposal: updated,
        markdown,
        itemCount: updated.items.length,
        mode: requestedMode,
        maxGoalRounds,
        savedFile: savedFile ?? null,
      }
    },
  })
}
