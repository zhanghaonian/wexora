import { describe, expect, it } from 'vitest'
import {
  approveLabelForMode,
  buildRevisionFeedback,
  clearPlanDraft,
  commentableLines,
  defaultPlanDraft,
  planDraftStorageKey,
  readPlanDraft,
  selectPlanReviewForCard,
  writePlanDraft,
  type PlanCardDraft,
} from '../plan-review-utils'
import type { StorageLike } from '../question-card-utils'

function fakeStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

describe('Plan 审批卡纯逻辑', () => {
  it('selectPlanReviewForCard 只认领合法 plan-review 提问，普通问题 / 审批 / 三选项意图让位', () => {
    const planReview = {
      kind: 'question',
      payload: {
        questions: [
          {
            id: 'plan-approval',
            question: '批准计划「重构」？',
            detail: '# 重构\n1. 拆模块',
            options: [{ label: '批准并执行' }, { label: '拒绝' }],
            intent: { kind: 'plan-review', approve: '批准并执行' },
          },
        ],
      },
    }
    expect(selectPlanReviewForCard({ interactions: [{ kind: 'approval' }, planReview] })).toBe(planReview)
    expect(selectPlanReviewForCard({ interactions: [{ kind: 'approval' }] })).toBeNull()
    expect(
      selectPlanReviewForCard({
        interactions: [{ kind: 'question', payload: { questions: [{ id: 'q', question: '选哪个？' }] } }],
      }),
    ).toBeNull()
  })

  it('草稿读写 / 持久化 / 清除完整往返，脏数据安全回落默认', () => {
    const store = fakeStorage()
    const key = planDraftStorageKey('s1', 'question:r1')
    const draft: PlanCardDraft = {
      ...defaultPlanDraft('# A\n1. 第一步'),
      markdown: '# A（已改）\n1. 第一步',
      mode: 'stepwise',
      maxGoalRounds: 12,
      annotations: [{ id: 'c1', line: 2, excerpt: '1. 第一步', text: '补充验收标准' }],
      extraNote: '保持兼容',
      tab: 'edit',
    }
    writePlanDraft(key, draft, store)
    expect(readPlanDraft(key, '# A\n1. 第一步', store)).toEqual(draft)

    store.setItem(key, '{"mode":"bad-mode","maxGoalRounds":-3,"annotations":[{"line":"x"}]}')
    const recovered = readPlanDraft(key, '# 原稿', store)
    expect(recovered.mode).toBe('auto')
    expect(recovered.maxGoalRounds).toBe(20)
    expect(recovered.annotations).toEqual([])
    expect(recovered.markdown).toBe('# 原稿')

    clearPlanDraft(key, store)
    expect(store.getItem(key)).toBeNull()
    expect(readPlanDraft(key, '# 原稿', store).markdown).toBe('# 原稿')
  })

  it('commentableLines 返回原始 1-based 行号；buildRevisionFeedback 汇总行批注/意见/修改稿', () => {
    const md = '# 标题\n\n1. 步骤一\n2. 步骤二'
    expect(commentableLines(md)).toEqual([
      { line: 1, text: '# 标题' },
      { line: 3, text: '1. 步骤一' },
      { line: 4, text: '2. 步骤二' },
    ])
    const text = buildRevisionFeedback({
      annotations: [{ id: 'a1', line: 3, excerpt: '1. 步骤一', text: '先加测试再改实现' }],
      extraNote: '  不要改公共 API  ',
      markdown: '# 标题\n\n1. 先写测试',
      originalMarkdown: md,
    })
    expect(text).toContain('第 3 行「1. 步骤一」：先加测试再改实现')
    expect(text).toContain('【补充意见】\n不要改公共 API')
    expect(text).toContain('【我修改后的计划稿（可参考）】')
  })

  it('approveLabelForMode 按模式给出明确按钮文案', () => {
    expect(approveLabelForMode('stepwise')).toContain('逐步')
    expect(approveLabelForMode('auto')).toContain('自动')
    expect(approveLabelForMode('goal')).toContain('Goal')
  })
})
