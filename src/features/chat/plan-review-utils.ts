/**
 * Plan 审批卡纯逻辑（执行模式元数据、行级批注反馈拼装、草稿持久化、composer 认领），
 * 与 DOM / 组件解耦，便于 Vitest 单测。
 */
import { isPlanReviewQuestions, type QuestionItemLike, type StorageLike } from './question-card-utils'

export type PlanExecutionMode = 'auto' | 'stepwise' | 'goal'
export type PlanReviewTab = 'preview' | 'edit' | 'annotate'

export interface PlanExecutionOption {
  value: PlanExecutionMode
  title: string
  shortDesc: string
  approveLabel: string
}

export const PLAN_EXECUTION_OPTIONS: readonly PlanExecutionOption[] = [
  {
    value: 'stepwise',
    title: '逐步审阅',
    shortDesc: '每步完成即暂停汇报，你确认后再走下一步',
    approveLabel: '批准 · 逐步执行',
  },
  {
    value: 'auto',
    title: '自动执行',
    shortDesc: '一次连续跑完所有条目，最后统一汇报',
    approveLabel: '批准 · 自动执行',
  },
  {
    value: 'goal',
    title: 'Goal 循环',
    shortDesc: '建立目标自动多轮推进，直到目标完成',
    approveLabel: '批准 · Goal 循环',
  },
]

export interface PlanAnnotation {
  id: string
  line: number
  excerpt: string
  text: string
}

export interface PlanCardDraft {
  markdown: string
  mode: PlanExecutionMode
  maxGoalRounds: number
  annotations: PlanAnnotation[]
  extraNote: string
  tab: PlanReviewTab
}

const memoryStore = new Map<string, string>()

function defaultStorage(): StorageLike | undefined {
  try {
    const store = (globalThis as { sessionStorage?: StorageLike }).sessionStorage
    return store ?? undefined
  } catch {
    return undefined
  }
}

export function isValidPlanMode(value: unknown): value is PlanExecutionMode {
  return value === 'auto' || value === 'stepwise' || value === 'goal'
}

export function planDraftStorageKey(sessionId: string, carrierKey: string): string {
  return `wexora:plan-review:${sessionId}:${carrierKey}`
}

export function defaultPlanDraft(markdown: string): PlanCardDraft {
  return {
    markdown,
    mode: 'auto',
    maxGoalRounds: 20,
    annotations: [],
    extraNote: '',
    tab: 'preview',
  }
}

export function readPlanDraft(
  storageKey: string,
  fallbackMarkdown: string,
  storage: StorageLike | undefined = defaultStorage(),
): PlanCardDraft {
  const fallback = defaultPlanDraft(fallbackMarkdown)
  if (storage === undefined) return fallback
  try {
    const raw = storage.getItem(storageKey) ?? memoryStore.get(storageKey)
    if (raw === null || raw === undefined) return fallback
    const parsed = JSON.parse(raw) as Partial<PlanCardDraft>
    const tab: PlanReviewTab = parsed.tab === 'edit' || parsed.tab === 'annotate' || parsed.tab === 'preview' ? parsed.tab : 'preview'
    return {
      markdown: typeof parsed.markdown === 'string' ? parsed.markdown : fallbackMarkdown,
      mode: isValidPlanMode(parsed.mode) ? parsed.mode : 'auto',
      maxGoalRounds:
        typeof parsed.maxGoalRounds === 'number' && Number.isFinite(parsed.maxGoalRounds) && parsed.maxGoalRounds > 0
          ? Math.min(256, Math.floor(parsed.maxGoalRounds))
          : 20,
      annotations: Array.isArray(parsed.annotations)
        ? parsed.annotations.filter(
            (a): a is PlanAnnotation =>
              a !== null && typeof a === 'object' && typeof a.line === 'number' && typeof a.text === 'string' && typeof a.excerpt === 'string' && typeof a.id === 'string',
          )
        : [],
      extraNote: typeof parsed.extraNote === 'string' ? parsed.extraNote : '',
      tab,
    }
  } catch {
    return fallback
  }
}

export function writePlanDraft(
  storageKey: string,
  draft: PlanCardDraft,
  storage: StorageLike | undefined = defaultStorage(),
): void {
  try {
    const raw = JSON.stringify(draft)
    memoryStore.set(storageKey, raw)
    storage?.setItem(storageKey, raw)
  } catch {
    /* 存储满或禁用时静默降级 */
  }
}

export function clearPlanDraft(
  storageKey: string,
  storage: StorageLike | undefined = defaultStorage(),
): void {
  memoryStore.delete(storageKey)
  try {
    storage?.removeItem(storageKey)
  } catch {
    /* ignore */
  }
}

/** 非空行（1-based 原始行号），供逐行批注列表使用。 */
export function commentableLines(markdown: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = []
  markdown.split(/\r?\n/).forEach((text, idx) => {
    if (text.trim().length > 0) out.push({ line: idx + 1, text: text.trim() })
  })
  return out
}

/** 单选协议中 custom 与 selected 互斥：修订意见必须走 `selected: []` + `custom`。 */
export function buildRevisionFeedback(input: {
  annotations: readonly PlanAnnotation[]
  extraNote: string
  markdown: string
  originalMarkdown: string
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
  if (input.markdown.trim().length > 0 && input.markdown.trim() !== input.originalMarkdown.trim()) {
    parts.push('', '【我修改后的计划稿（可参考）】', input.markdown.trim())
  }
  return parts.join('\n')
}

/** 在 composer 链上认领 plan-review 提问；普通问题与审批返回 null 交给各自卡片。 */
export function selectPlanReviewForCard({
  interactions,
}: {
  interactions?: Array<{ kind?: string; payload?: { questions?: QuestionItemLike[] } }>
}): unknown {
  if (!Array.isArray(interactions)) return null
  for (const item of interactions) {
    if (item?.kind !== 'question') continue
    const questions = item.payload?.questions
    if (!Array.isArray(questions)) continue
    if (isPlanReviewQuestions(questions)) return item
  }
  return null
}

export function approveLabelForMode(mode: PlanExecutionMode): string {
  return PLAN_EXECUTION_OPTIONS.find((item) => item.value === mode)?.approveLabel ?? '批准并执行'
}
