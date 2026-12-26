/**
 * B3：提问卡纯逻辑（草稿读写、校验、答案编码、plan-review 分流），与 DOM 解耦便于单测。
 */

export interface QuestionOptionLike {
  label: string
  description?: string
}

export interface QuestionItemLike {
  id: string
  question: string
  header?: string
  detail?: string
  options?: QuestionOptionLike[]
  multiSelect?: boolean
  intent?: { kind: string; approve: string }
}

export interface QuestionDraftEntry {
  selected: string[]
  custom: string
}

export type QuestionDraftMap = Record<string, QuestionDraftEntry>

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

const memoryDrafts = new Map<string, string>()

function defaultStorage(): StorageLike | null {
  try {
    const store = (globalThis as { sessionStorage?: StorageLike }).sessionStorage
    if (store === undefined) return null
    return store
  } catch {
    return null
  }
}

export function isPlanReviewQuestions(questions: readonly QuestionItemLike[]): boolean {
  if (questions.length !== 1) return false
  const q = questions[0]!
  if (q.intent?.kind !== 'plan-review' || q.multiSelect === true) return false
  if (q.detail === undefined || q.detail.length === 0) return false
  const options = q.options ?? []
  if (options.length === 0 || options.length > 2) return false
  return options.some((option) => option.label === q.intent?.approve)
}

/** 官方 key 形如 `question:<rpcId>`；只按最后一个冒号切分，兼容前缀变化。 */
export function rpcIdFromWaitKey(key: string): string {
  const idx = key.lastIndexOf(':')
  return idx >= 0 ? key.slice(idx + 1) : key
}

export function questionDraftStorageKey(sessionId: string, waitKey: string): string {
  return `wexora:qdraft:${sessionId}:${waitKey}`
}

export function readQuestionDraft(
  storageKey: string,
  questions: readonly QuestionItemLike[],
  storage: StorageLike | null = defaultStorage(),
): QuestionDraftMap {
  let raw: string | null = null
  try {
    raw = storage !== null ? storage.getItem(storageKey) : (memoryDrafts.get(storageKey) ?? null)
  } catch {
    raw = memoryDrafts.get(storageKey) ?? null
  }
  const result: QuestionDraftMap = {}
  for (const q of questions) result[q.id] = { selected: [], custom: '' }
  if (raw === null || raw === '') return result
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed === null || typeof parsed !== 'object') return result
    for (const q of questions) {
      const row = parsed[q.id]
      if (row === null || typeof row !== 'object') continue
      const item = row as { selected?: unknown; custom?: unknown }
      const labels = new Set((q.options ?? []).map((o) => o.label))
      const selected = Array.isArray(item.selected)
        ? item.selected.filter((v): v is string => typeof v === 'string' && labels.has(v))
        : []
      result[q.id] = {
        selected: q.multiSelect === true ? selected : selected.slice(0, 1),
        custom: typeof item.custom === 'string' ? item.custom : '',
      }
    }
  } catch {
    /* 草稿损坏时回退空草稿 */
  }
  return result
}

export function writeQuestionDraft(
  storageKey: string,
  draft: QuestionDraftMap,
  storage: StorageLike | null = defaultStorage(),
): void {
  const serialized = JSON.stringify(draft)
  memoryDrafts.set(storageKey, serialized)
  try {
    storage?.setItem(storageKey, serialized)
  } catch {
    /* 存储已满时内存兜底仍在 */
  }
}

export function clearQuestionDraft(
  storageKey: string,
  storage: StorageLike | null = defaultStorage(),
): void {
  memoryDrafts.delete(storageKey)
  try {
    storage?.removeItem(storageKey)
  } catch {
    /* ignore */
  }
}

export function entryFor(draft: QuestionDraftMap, questionId: string): QuestionDraftEntry {
  return draft[questionId] ?? { selected: [], custom: '' }
}

export function isQuestionAnswered(question: QuestionItemLike, draft: QuestionDraftMap): boolean {
  const entry = entryFor(draft, question.id)
  if (entry.custom.trim().length > 0) return true
  const labels = new Set((question.options ?? []).map((o) => o.label))
  return entry.selected.some((label) => labels.has(label))
}

export function missingQuestionIds(
  questions: readonly QuestionItemLike[],
  draft: QuestionDraftMap,
): string[] {
  return questions.filter((q) => !isQuestionAnswered(q, draft)).map((q) => q.id)
}

/** 编码与 `matchesQuestions` 严格兼容：单选 custom 与 selected 互斥，多选可并存。 */
export function buildQuestionAnswerValue(
  sessionId: string,
  questions: readonly QuestionItemLike[],
  draft: QuestionDraftMap,
): { sessionId: string; answer: { answers: Array<{ id: string; selected: string[]; custom?: string }> } } {
  const answers = questions.map((q) => {
    const entry = entryFor(draft, q.id)
    const labels = new Set((q.options ?? []).map((o) => o.label))
    const validSelected = entry.selected.filter((label) => labels.has(label))
    const custom = entry.custom.trim()
    const selected =
      q.multiSelect === true ? [...new Set(validSelected)] : custom.length > 0 ? [] : validSelected.slice(0, 1)
    return {
      id: q.id,
      selected,
      ...(custom.length > 0 ? { custom } : {}),
    }
  })
  return { sessionId, answer: { answers } }
}

/** 在 composer 链上认领普通非阻塞问题；plan-review 返回 null 自动回落官方计划卡。 */
export function selectQuestionForCard({
  interactions,
}: {
  interactions?: Array<{ kind?: string; payload?: { questions?: QuestionItemLike[] } }>
}): unknown {
  if (!Array.isArray(interactions)) return null
  for (const item of interactions) {
    if (item?.kind !== 'question') continue
    const questions = item.payload?.questions
    if (!Array.isArray(questions) || questions.length === 0) continue
    if (isPlanReviewQuestions(questions)) continue
    return item
  }
  return null
}

/** 把选项末尾的 `(Recommended)` / `（推荐）` 拆成徽标，返回作答仍用原始 label。 */
export function splitRecommendLabel(label: string): { text: string; recommended: boolean } {
  const match = label.match(/^(.*?)\s*(?:\((?:recommended)\)|（推荐）|\(推荐\))\s*$/i)
  if (match !== null && match[1].trim().length > 0) return { text: match[1].trim(), recommended: true }
  return { text: label, recommended: false }
}
