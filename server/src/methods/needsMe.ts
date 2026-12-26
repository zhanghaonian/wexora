/**
 * B3：Needs Me 待处理收件箱与非阻塞提问控制 RPC。
 *
 *   - `needsMe.list`   跨会话聚合未决的提问（含已转后台的提问）与工具审批，供侧栏收件箱读取；
 *   - `question.skip`  「全部跳过」：立即释放模型按默认假设继续（非错误结果），并关闭提问卡；
 *   - `question.defer` 「后台作答，先继续干活」：立即释放模型，卡片继续留在会话与收件箱。
 */
import type { MethodHandler } from '../rpc/router.js'
import { RpcFailure } from '../rpc/protocol.js'
import { questionService, type AskUserQuestionItem } from '../services/questions.js'
import type { SessionService } from '../services/sessions.js'
import type { PendingApproval } from '../services/plans.js'

export interface NeedsMeDeps {
  sessions: SessionService
  plans: { pendingApprovals: (sessionId: string) => PendingApproval[] }
}

export type NeedsMeItem =
  | {
      kind: 'question'
      key: string
      sessionId: string
      sessionTitle: string
      rpcId: string
      questions: AskUserQuestionItem[]
      detached: boolean
      createdAt: number
    }
  | {
      kind: 'approval'
      key: string
      sessionId: string
      sessionTitle: string
      approvalId: string
      rpcId?: string
      toolName: string
      target?: string
      reason?: string
      risk?: string
      createdAt: number
    }

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpcFailure('bad-request', `${field} is required`, { issues: [`${field} is required`] })
  }
  return value.trim()
}

export function needsMeMethods(deps: NeedsMeDeps): Record<string, MethodHandler> {
  const { sessions, plans } = deps
  return {
    'needsMe.list': async () => {
      const summary = sessions.list().items
      const titles = new Map(
        summary.map((row) => {
          const raw = row.projections?.values?.title
          return [row.sessionId, typeof raw === 'string' && raw.trim().length > 0 ? raw : row.sessionId] as const
        }),
      )
      const items: NeedsMeItem[] = []

      for (const row of questionService.allPendingQuestions()) {
        items.push({
          kind: 'question',
          key: `question:${row.rpcId}`,
          sessionId: row.sessionId,
          sessionTitle: titles.get(row.sessionId) ?? row.sessionId,
          rpcId: row.rpcId,
          questions: row.questions,
          detached: row.detached,
          createdAt: row.createdAt,
        })
      }

      for (const sessionId of titles.keys()) {
        for (const approval of plans.pendingApprovals(sessionId)) {
          items.push({
            kind: 'approval',
            key: `approval:${approval.approvalId}`,
            sessionId: approval.sessionId,
            sessionTitle: titles.get(sessionId) ?? sessionId,
            approvalId: approval.approvalId,
            ...(approval.rpcId.length > 0 ? { rpcId: approval.rpcId } : {}),
            toolName: approval.toolName,
            ...(approval.target === undefined ? {} : { target: approval.target }),
            ...(approval.reason === undefined ? {} : { reason: approval.reason }),
            ...(approval.risk?.risk === undefined ? {} : { risk: approval.risk.risk }),
            createdAt: approval.createdAt,
          })
        }
      }

      items.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key))
      return { items, total: items.length }
    },

    'question.skip': async (payload) => {
      const obj = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const rpcId = requireId(obj.rpcId, 'rpcId')
      return questionService.skip(rpcId)
    },

    'question.defer': async (payload) => {
      const obj = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      const rpcId = requireId(obj.rpcId, 'rpcId')
      return { accepted: questionService.detachTool(rpcId) }
    },
  }
}
