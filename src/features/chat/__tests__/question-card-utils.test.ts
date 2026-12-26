import { describe, expect, it } from 'vitest'
import {
  buildQuestionAnswerValue,
  clearQuestionDraft,
  isPlanReviewQuestions,
  missingQuestionIds,
  questionDraftStorageKey,
  readQuestionDraft,
  rpcIdFromWaitKey,
  selectQuestionForCard,
  splitRecommendLabel,
  writeQuestionDraft,
  type QuestionItemLike,
  type StorageLike,
} from '../question-card-utils'

function fakeStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
  }
}

const QUESTIONS: QuestionItemLike[] = [
  { id: 'q1', question: '选哪个方案？', options: [{ label: '方案 A (Recommended)' }, { label: '方案 B' }] },
  { id: 'q2', question: '关注哪些方面？', multiSelect: true, options: [{ label: '性能' }, { label: '成本' }] },
  { id: 'q3', question: '补充说明？' },
]

describe('B3：提问卡草稿与答案编码', () => {
  it('草稿写入后跨读取（模拟切会话重挂）完整恢复，提交后清除', () => {
    const store = fakeStorage()
    const key = questionDraftStorageKey('s1', 'question:q-1')
    writeQuestionDraft(
      key,
      {
        q1: { selected: ['方案 B'], custom: '' },
        q2: { selected: ['性能', '成本'], custom: '兼顾体验' },
        q3: { selected: [], custom: '晚上低峰发布' },
      },
      store,
    )
    const restored = readQuestionDraft(key, QUESTIONS, store)
    expect(restored.q1?.selected).toEqual(['方案 B'])
    expect(restored.q2?.selected).toEqual(['性能', '成本'])
    expect(restored.q2?.custom).toBe('兼顾体验')
    expect(restored.q3?.custom).toBe('晚上低峰发布')

    clearQuestionDraft(key, store)
    const after = readQuestionDraft(key, QUESTIONS, store)
    expect(after.q1?.selected).toEqual([])
    expect(after.q3?.custom).toBe('')
  })

  it('单选 custom 与 selected 互斥；多选 selected 与 custom 可并存；缺失题校验准确', () => {
    const draft = {
      q1: { selected: ['方案 A (Recommended)'], custom: '改用自己集群' },
      q2: { selected: ['性能'], custom: '优先内存占用' },
      q3: { selected: [], custom: '' },
    }
    expect(missingQuestionIds(QUESTIONS, draft)).toEqual(['q3'])
    const value = buildQuestionAnswerValue('s1', QUESTIONS, draft)
    expect(value.answer.answers[0]).toEqual({ id: 'q1', selected: [], custom: '改用自己集群' })
    expect(value.answer.answers[1]).toEqual({ id: 'q2', selected: ['性能'], custom: '优先内存占用' })
  })

  it('读取草稿时过滤掉已不在当前问题里的选项标签', () => {
    const store = fakeStorage()
    const key = 'k'
    writeQuestionDraft(key, { q1: { selected: ['已删除的旧选项'], custom: '' } }, store)
    const restored = readQuestionDraft(key, QUESTIONS, store)
    expect(restored.q1?.selected).toEqual([])
    expect(missingQuestionIds([QUESTIONS[0]!], restored)).toEqual(['q1'])
  })

  it('plan-review 计划审批交回官方卡；普通问题或超两项选项的 review 由增强卡接管', () => {
    const planReview: QuestionItemLike[] = [
      {
        id: 'p1',
        question: '批准计划？',
        detail: '计划正文',
        options: [{ label: '批准' }, { label: '拒绝' }],
        intent: { kind: 'plan-review', approve: '批准' },
      },
    ]
    expect(isPlanReviewQuestions(planReview)).toBe(true)
    expect(selectQuestionForCard({ interactions: [{ kind: 'question', payload: { questions: planReview } }] })).toBeNull()

    const normal = { kind: 'question', payload: { questions: QUESTIONS } }
    expect(selectQuestionForCard({ interactions: [{ kind: 'approval' }, normal] })).toBe(normal)
  })

  it('推荐后缀解析与 rpcId 提取正确', () => {
    expect(splitRecommendLabel('方案 A (Recommended)')).toEqual({ text: '方案 A', recommended: true })
    expect(splitRecommendLabel('默认方案（推荐）')).toEqual({ text: '默认方案', recommended: true })
    expect(splitRecommendLabel('普通选项')).toEqual({ text: '普通选项', recommended: false })
    expect(rpcIdFromWaitKey('question:question-9x')).toBe('question-9x')
  })
})
