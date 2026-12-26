/**
 * 问答域（桌面版风格）：模型调用 `ask_user_question` 时挂起工具循环，
 * 前端官方 `dsh-client-ui-user-questions` 消费 mux 帧 `question/requested`
 * 渲染问答卡片，用户作答后 POST `/api/respond`，本服务校验并唤醒 waiter。
 *
 * 契约来源（只读参考，以源码为准）：
 *   - `@deepseek-ai/dsh-host-apiproxy`（lib/index.js：pendingQuestions /
 *     claimQuestion / matchesQuestions / questionResponsePayloadSchema /
 *     respond；lib/types/api/questions.d.ts、questions.schema.d.ts、
 *     events.schema.d.ts 的 MuxFrame 联合）
 *   - `@deepseek-ai/dsh-user-questions`（README.zh.md 与 lib/types/types.d.ts）
 *   - `@deepseek-ai/dsh-tool-ask-user`（工具参数 `multi_select` → 线上
 *     `multiSelect` 的转换、成功紧凑 JSON、失败 `Error: ...` 文本）
 *
 * wire 摘要：
 *   server-request method='question/requested' rpcId=稳定 id
 *     payload = { type:'question/requested', sessionId, questions }
 *   server-request method='question/resolved'  rpcId=总线新 id（纯推送）
 *     payload = { type:'question/resolved', sessionId, questionRpcId, outcome }
 *   client-response（POST /api/respond）rpcId 原样回显 requested 帧的 rpcId
 *     result.value = { sessionId, answer: { answers: [{ id, selected, custom? }] } }
 *     取消 = result.ok:false 且 error.code==='cancelled'
 *
 * 与审批（plans.ts）的区别：审批回执带 approvalId + outcome，问答回执带
 * answer，且「问题标识」就是 requested 帧的 rpcId（载荷里没有资源 id）。
 */
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { eventBus } from './events.js'
import type { ToolDefinition, ToolResult } from '../tools/registry.js'

// ------------------------------------------------------------------ 词汇

/** 一个可选项（UI 渲染成菜单项）。 */
export interface AskUserQuestionOption {
  label: string
  description?: string
}

/** 呈现意图：认识该标签的 UI 可换皮肤，但回答编码完全一致。 */
export interface AskUserQuestionIntent {
  kind: 'plan-review'
  approve: string
}

/** 一次提问（线上形状；工具侧的 `multi_select` 会被映射成 `multiSelect`）。 */
export interface AskUserQuestionItem {
  /** 调用方给的稳定 id，回执原样带回。 */
  id: string
  /** 要展示的问题。 */
  question: string
  /** 可选辅助文本（不变成选项标签）。 */
  detail?: string
  /** 可选短标题 / 分组标签。 */
  header?: string
  /** 可选选项列表。 */
  options?: AskUserQuestionOption[]
  /** 是否多选，默认单选。 */
  multiSelect?: boolean
  /** 可选呈现意图。 */
  intent?: AskUserQuestionIntent
}

/** 一个问题回答。 */
export interface AskUserQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

/** 一次 ask 的完整回答批（一轮 ask 一批，不按问题拆分）。 */
export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[]
}

// ------------------------------------------------------------------ 帧载荷

export interface QuestionRequestedFrame {
  type: 'question/requested'
  sessionId: string
  questions: AskUserQuestionItem[]
}

export interface QuestionResolvedFrame {
  type: 'question/resolved'
  sessionId: string
  questionRpcId: string
  outcome: 'answered' | 'cancelled'
}

/** `/api/respond` 的 client-response（结构上与 rpc/protocol.ts 的 ClientResponse 兼容）。 */
export interface QuestionResponseMessage {
  rpcId: string
  result: {
    ok: boolean
    value?: unknown
    error?: { code: string; message: string; details?: Record<string, unknown> }
  }
}

export type QuestionReceipt = { accepted: boolean; reason?: 'not-pending' | 'bad-response' }

// ------------------------------------------------------------------ 错误

/** 工具级失败（消息与框架的 UserQuestionError 文案一致，工具结果前缀 `Error: `）。 */
export class QuestionError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'ASK_ABORTED'
      | 'ASK_CANCELLED'
      | 'EMPTY_QUESTIONS'
      | 'BAD_INTENT'
      | 'NO_SESSION'
      | 'INVALID_QUESTION',
  ) {
    super(message)
    this.name = 'QuestionError'
  }
}

// ------------------------------------------------------------------ 常量

/** 挂起等人工作答的默认超时（与审批同一量级）。 */
export const DEFAULT_QUESTION_TIMEOUT_MS = 10 * 60_000

/**
 * B3：非阻塞提问的前台等待窗口。窗口内用户作答则直接回给工具循环；
 * 超时或用户主动点「后台作答」后工具立即带 deferred 结果继续跑，提问卡仍保留。
 */
export const DEFAULT_QUESTION_GRACE_MS = 60_000

/** B3：转入后台后仍保留在收件箱的最长时长（24h 后自动清理卡片）。 */
export const DETACHED_QUESTION_TTL_MS = 24 * 60 * 60_000

// ------------------------------------------------------------------ 会话上下文

/**
 * 会话上下文（AsyncLocalStorage）：工具注册中心（registry.run）只把 `args`
 * 交给工具，不带 sessionId；工作流直连 registry 时也没有会话。这里用
 * AsyncLocalStorage 而非模块级变量：后者会被上一个会话污染，并发回合 /
 * 工作流调用时可能把问答挂到错误的会话上。
 */
const questionSessionStorage = new AsyncLocalStorage<string | undefined>()

export function runWithQuestionSession<T>(sessionId: string, fn: () => T): T {
  return questionSessionStorage.run(sessionId, fn)
}

export function getCurrentQuestionSession(): string | undefined {
  return questionSessionStorage.getStore()
}

// ------------------------------------------------------------------ 服务

/** B3：非阻塞提问工具的最终归宿。 */
export type QuestionToolOutcome =
  | { kind: 'answered'; answer: AskUserQuestionAnswer }
  | { kind: 'deferred' }
  | { kind: 'skipped' }

interface PendingQuestion {
  rpcId: string
  sessionId: string
  questions: AskUserQuestionItem[]
  resolve: (answer: AskUserQuestionAnswer) => void
  reject: (error: Error) => void
  signal?: AbortSignal
  onAbort?: () => void
  timeout?: ReturnType<typeof setTimeout>
  createdAt: number
  /** B3：非阻塞工具提问专属——直接以 outcome 结算工具 Promise。 */
  resolveTool?: (outcome: QuestionToolOutcome) => void
  /** B3：工具已带 deferred 结果继续运行，卡片仍在等待用户稍后作答。 */
  detached?: boolean
}

export class QuestionService {
  /** rpcId → 未决问答（框架的 pendingQuestions）。 */
  private readonly pending = new Map<string, PendingQuestion>()
  /** B3：后台提问被作答后，把答案作为后续输入投递回会话的回调（index.ts 接线）。 */
  private answerSink: ((sessionId: string, text: string) => void) | undefined

  setAnswerSink(sink: ((sessionId: string, text: string) => void) | undefined): void {
    this.answerSink = sink
  }

  /** B3：Needs Me 收件箱聚合读取全部会话的未决问答。 */
  allPendingQuestions(): Array<{
    rpcId: string
    sessionId: string
    questions: AskUserQuestionItem[]
    createdAt: number
    detached: boolean
  }> {
    return [...this.pending.values()].map((row) => ({
      rpcId: row.rpcId,
      sessionId: row.sessionId,
      questions: row.questions.map(cloneQuestion),
      createdAt: row.createdAt,
      detached: row.detached === true,
    }))
  }

  /** 该 rpcId 是否是已登记的待答问题帧。 */
  isPending(rpcId: string): boolean {
    return this.pending.has(rpcId)
  }

  /** 某会话当前的未决问答（调试 / UI 待办面用）。 */
  pendingQuestions(sessionId: string): Array<{ rpcId: string; sessionId: string; questions: AskUserQuestionItem[]; createdAt: number }> {
    return [...this.pending.values()]
      .filter((row) => row.sessionId === sessionId)
      .map((row) => ({ rpcId: row.rpcId, sessionId: row.sessionId, questions: row.questions.map(cloneQuestion), createdAt: row.createdAt }))
  }

  /**
   * 发起一次问答：校验 → 生成稳定 rpcId → 登记 pending → 发 `question/requested`
   * 帧 → 返回 Promise（回执 / 取消 / 超时才落地）。
   */
  ask(sessionId: string, questions: AskUserQuestionItem[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<AskUserQuestionAnswer> {
    const id = requireSession(sessionId)
    // 框架顺序：先 signal，后空问题（ASK_ABORTED 优先于 EMPTY_QUESTIONS）。
    if (opts.signal?.aborted === true) {
      throw new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
    }
    const normalized = normalizeQuestions(questions)
    if (normalized.length === 0) {
      throw new QuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    const rpcId = nextQuestionRpcId()
    const timeoutMs = opts.timeoutMs ?? DEFAULT_QUESTION_TIMEOUT_MS
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      const pending: PendingQuestion = {
        rpcId,
        sessionId: id,
        questions: normalized.map(cloneQuestion),
        resolve,
        reject,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        createdAt: Date.now(),
      }
      // 中止：发 resolved(cancelled) 并把 waiter 以 ASK_ABORTED 拒掉。
      const onAbort = (): void => {
        this.claim(pending, 'cancelled')
        pending.reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
      }
      if (opts.signal !== undefined) {
        pending.onAbort = onAbort
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      // 超时按 aborted 处理（框架的 provider 自身不超时，这里按本域约定）。
      const timeout = setTimeout(() => {
        this.claim(pending, 'cancelled')
        pending.reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
      }, timeoutMs)
      if (typeof timeout.unref === 'function') timeout.unref()
      pending.timeout = timeout
      // 先登记再发帧：回执可能比 publish 的监听者派发更快，登记必须先行。
      this.pending.set(rpcId, pending)
      const frame: QuestionRequestedFrame = {
        type: 'question/requested',
        sessionId: id,
        questions: normalized.map(cloneQuestion),
      }
      // rpcId 由服务层指定（客户端回执原样带回），与 approval/requested 同款。
      eventBus.publish('mux', 'question/requested', frame, rpcId)
    })
  }

  /**
   * 落地客户端回执（`/api/respond`）。
   * 成功：校验整批回答与 pending questions 严格匹配后发 resolved(answered) 并唤醒。
   * 取消：`result.ok:false` 且 `error.code==='cancelled'` → resolved(cancelled) + ASK_CANCELLED。
   */
  respond(message: QuestionResponseMessage): QuestionReceipt {
    const pending = this.pending.get(message.rpcId)
    if (pending === undefined) return { accepted: false, reason: 'not-pending' }
    const result = message.result
    if (result.ok !== true) {
      if (result.error?.code !== 'cancelled') return { accepted: false, reason: 'bad-response' }
      this.claim(pending, 'cancelled')
      pending.reject(new QuestionError('the user cancelled ask_user_question', 'ASK_CANCELLED'))
      return { accepted: true }
    }
    const parsed = parseAnswerPayload(result.value)
    if (parsed === undefined) return { accepted: false, reason: 'bad-response' }
    const payload = { sessionId: parsed.sessionId, answer: parsed.answer }
    if (!matchesQuestions(payload, pending)) return { accepted: false, reason: 'bad-response' }
    const wasDetached = pending.detached === true
    this.claim(pending, 'answered')
    pending.resolve(payload.answer)
    if (pending.resolveTool !== undefined) {
      pending.resolveTool({ kind: 'answered', answer: payload.answer })
      if (wasDetached) {
        // B3：工具早已带着 deferred 结果继续执行，用户此刻的作答改走会话消息投递，
        // 在下一个工具边界（运行中）或新回合（空闲时）送进模型上下文。
        const text = formatDeferredAnswerMessage(pending.questions, payload.answer)
        try {
          this.answerSink?.(pending.sessionId, text)
        } catch (error) {
          console.warn('[wexora-server] 后台问答答案投递回调失败：', error)
        }
      }
    }
    return { accepted: true }
  }

  /**
   * B3：非阻塞提问工具入口（仅用于非 plan-review 的 `ask_user_question`）。
   * 前台 `graceMs` 内作答 → 立即把答案交回当前工具循环；超时未答 → 工具带
   * `{ kind: 'deferred' }` 继续执行，卡片与未决登记保留，稍后作答由 answerSink 投递。
   */
  askForTool(
    sessionId: string,
    questions: AskUserQuestionItem[],
    opts: { signal?: AbortSignal; graceMs?: number } = {},
  ): Promise<QuestionToolOutcome> {
    const id = requireSession(sessionId)
    if (opts.signal?.aborted === true) {
      return Promise.reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
    }
    const normalized = normalizeQuestions(questions)
    // 计划审批（plan-review）属于必须当场决策的门禁，保持严格阻塞语义。
    if (normalized.some((q) => q.intent !== undefined)) {
      return this.ask(sessionId, normalized, opts.signal !== undefined ? { signal: opts.signal } : {}).then((answer) => ({
        kind: 'answered' as const,
        answer,
      }))
    }
    const envGrace = Number(process.env.WEXORA_QUESTION_GRACE_MS)
    const graceMs = opts.graceMs ?? (Number.isFinite(envGrace) && envGrace >= 0 && process.env.WEXORA_QUESTION_GRACE_MS !== undefined ? envGrace : DEFAULT_QUESTION_GRACE_MS)
    return new Promise<QuestionToolOutcome>((resolve, reject) => {
      const pending: PendingQuestion = {
        rpcId: nextQuestionRpcId(),
        sessionId: id,
        questions: normalized.map(cloneQuestion),
        resolve: (answer) => resolve({ kind: 'answered', answer }),
        reject,
        resolveTool: (outcome) => resolve(outcome),
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
        createdAt: Date.now(),
      }
      const onAbort = (): void => {
        if (pending.detached === true) return
        this.claim(pending, 'cancelled')
        pending.reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
      }
      if (opts.signal !== undefined) {
        pending.onAbort = onAbort
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      // 前台计时器到期即转后台，不 reject、不发 resolved 帧。
      const timeout = setTimeout(() => {
        if (pending.detached !== true) this.detachTool(pending.rpcId)
      }, graceMs)
      if (typeof timeout.unref === 'function') timeout.unref()
      pending.timeout = timeout
      this.pending.set(pending.rpcId, pending)
      const frame: QuestionRequestedFrame = {
        type: 'question/requested',
        sessionId: id,
        questions: normalized.map(cloneQuestion),
      }
      eventBus.publish('mux', 'question/requested', frame, pending.rpcId)
      if (graceMs === 0) this.detachTool(pending.rpcId)
    })
  }

  /** B3：把仍在挂起的非阻塞工具提问立即转为「后台待答」，释放模型继续干活。 */
  detachTool(rpcId: string): boolean {
    const pending = this.pending.get(rpcId)
    if (pending === undefined || pending.resolveTool === undefined || pending.detached === true) return false
    pending.detached = true
    if (pending.timeout !== undefined) clearTimeout(pending.timeout)
    const ttl = setTimeout(() => {
      this.claim(pending, 'cancelled')
    }, DETACHED_QUESTION_TTL_MS)
    if (typeof ttl.unref === 'function') ttl.unref()
    pending.timeout = ttl
    pending.resolveTool({ kind: 'deferred' })
    return true
  }

  /** B3：Skip all——立即释放模型按默认假设继续（返回非错误结果），并关闭提问卡。 */
  skip(rpcId: string): { accepted: boolean } {
    const pending = this.pending.get(rpcId)
    if (pending === undefined) return { accepted: false }
    this.claim(pending, 'answered')
    if (pending.resolveTool !== undefined) {
      pending.resolveTool({ kind: 'skipped' })
    } else {
      pending.reject(new QuestionError('the user skipped ask_user_question', 'ASK_CANCELLED'))
    }
    return { accepted: true }
  }

  /**
   * 主动撤销（用户关闭请求 / 会话取消）：默认撤该会话全部未决问答，
   * 也可只撤指定 rpcId。返回撤下的条数。
   */
  cancel(sessionId: string, rpcId?: string): number {
    const id = sessionId.trim()
    const targets = [...this.pending.values()].filter(
      (row) => row.sessionId === id && (rpcId === undefined || row.rpcId === rpcId),
    )
    for (const pending of targets) {
      this.claim(pending, 'cancelled')
      pending.reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
    }
    return targets.length
  }

  /**
   * 结算一个 pending：先同步删 map（第一个 claimer 赢），清 timer / abort 监听，
   * 发 `question/resolved`。返回是否由本次调用真正结算。
   */
  private claim(pending: PendingQuestion, outcome: 'answered' | 'cancelled'): boolean {
    if (this.pending.get(pending.rpcId) !== pending) return false
    this.pending.delete(pending.rpcId)
    if (pending.timeout !== undefined) clearTimeout(pending.timeout)
    if (pending.signal !== undefined && pending.onAbort !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
    const frame: QuestionResolvedFrame = {
      type: 'question/resolved',
      sessionId: pending.sessionId,
      questionRpcId: pending.rpcId,
      outcome,
    }
    // resolved 是纯推送，rpcId 由总线分配（框架的 broadcast 同款）。
    eventBus.publishMux('question/resolved', frame)
    return true
  }
}

/** 全局单例（plans.ts 的 respond 要按 rpcId / 载荷转发到这里）。 */
export const questionService = new QuestionService()

// ------------------------------------------------------------------ rpcId

let questionSeq = 0

function nextQuestionRpcId(): string {
  questionSeq += 1
  return `question-${questionSeq.toString(36)}`
}

// ------------------------------------------------------------------ 归一 / 校验

function requireSession(sessionId: string): string {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new QuestionError('ask_user_question requires an active session', 'NO_SESSION')
  }
  return sessionId.trim()
}

function cloneQuestion(question: AskUserQuestionItem): AskUserQuestionItem {
  return {
    id: question.id,
    question: question.question,
    ...(question.detail === undefined ? {} : { detail: question.detail }),
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.options === undefined
      ? {}
      : { options: question.options.map((option) => ({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })) }),
    ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
    ...(question.intent === undefined ? {} : { intent: { kind: question.intent.kind, approve: question.intent.approve } }),
  }
}

/**
 * 把工具入参归一成线上 `AskUserQuestionItem`：`multi_select` → `multiSelect`，
 * 丢弃工具未承载的字段之外的噪声。形状校验严格对齐框架的 item schema。
 */
export function normalizeQuestions(value: unknown): AskUserQuestionItem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new QuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
  }
  return value.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new QuestionError(`question at index ${index} must be an object`, 'INVALID_QUESTION')
    }
    const record = raw as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (id.length === 0) {
      throw new QuestionError(`question at index ${index} requires a non-empty id`, 'INVALID_QUESTION')
    }
    if (typeof record.question !== 'string' || record.question.trim().length === 0) {
      throw new QuestionError(`question "${id}" requires a non-empty question`, 'INVALID_QUESTION')
    }
    const item: AskUserQuestionItem = { id, question: record.question }
    if (typeof record.header === 'string' && record.header.trim().length > 0) item.header = record.header
    if (typeof record.detail === 'string' && record.detail.trim().length > 0) item.detail = record.detail
    if (record.options !== undefined) {
      if (!Array.isArray(record.options)) {
        throw new QuestionError(`question "${id}" options must be an array`, 'INVALID_QUESTION')
      }
      item.options = record.options.map((option, optionIndex) => {
        if (typeof option !== 'object' || option === null || Array.isArray(option)) {
          throw new QuestionError(`question "${id}" option at index ${optionIndex} must be an object`, 'INVALID_QUESTION')
        }
        const row = option as Record<string, unknown>
        if (typeof row.label !== 'string') {
          throw new QuestionError(`question "${id}" option at index ${optionIndex} requires a label`, 'INVALID_QUESTION')
        }
        return { label: row.label, ...(typeof row.description === 'string' ? { description: row.description } : {}) }
      })
    }
    const multi = record.multiSelect ?? record.multi_select
    if (multi !== undefined) {
      if (typeof multi !== 'boolean') {
        throw new QuestionError(`question "${id}" multiSelect must be a boolean`, 'INVALID_QUESTION')
      }
      item.multiSelect = multi
    }
    if (record.intent !== undefined) {
      item.intent = normalizeIntent(record.intent, id)
      // dsh-user-questions 的两条 BAD_INTENT 断言：approve 必须命中本问题自身的
      // 选项；意图必须落在带 detail 的问题上（detail 才是它自称在审阅的东西）。
      if (!(item.options ?? []).some((option) => option.label === item.intent!.approve)) {
        throw new QuestionError(
          `question ${id} declares intent ${item.intent.kind} whose approve label ${JSON.stringify(item.intent.approve)} names none of its options`,
          'BAD_INTENT',
        )
      }
      if (item.detail === undefined) {
        throw new QuestionError(`question ${id} declares intent ${item.intent.kind} without the detail it reviews`, 'BAD_INTENT')
      }
    }
    return item
  })
}

function normalizeIntent(value: unknown, questionId: string): AskUserQuestionIntent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new QuestionError(`question "${questionId}" intent must be an object`, 'BAD_INTENT')
  }
  const record = value as Record<string, unknown>
  if (record.kind !== 'plan-review' || typeof record.approve !== 'string') {
    throw new QuestionError(`question "${questionId}" has an unsupported intent`, 'BAD_INTENT')
  }
  return { kind: 'plan-review', approve: record.approve }
}

/**
 * 校验一批回答是否与 pending questions 完全匹配（框架 matchesQuestions 同款）：
 *   - sessionId 一致；answers 数量 / 顺序 / id 逐项一致；
 *   - selected 无重复；custom 去空白后不能为空；
 *   - 单选（multiSelect !== true）：custom 与 selected 互斥，且 selected ≤ 1；
 *   - selected 的每个标签都必须落在该问题自己的 options 内。
 */
export function matchesQuestions(
  payload: { sessionId: string; answer: AskUserQuestionAnswer },
  pending: { sessionId: string; questions: AskUserQuestionItem[] },
): boolean {
  if (payload.sessionId !== pending.sessionId) return false
  const answers = payload.answer.answers
  if (answers.length !== pending.questions.length) return false
  return answers.every((answer, index) => {
    const question = pending.questions[index]!
    if (answer.id !== question.id) return false
    if (new Set(answer.selected).size !== answer.selected.length) return false
    const custom = answer.custom?.trim()
    if (custom !== undefined && custom === '') return false
    if (question.multiSelect !== true) {
      if (custom !== undefined && answer.selected.length > 0) return false
      if (answer.selected.length > 1) return false
    }
    const labels = new Set(question.options?.map((option) => option.label) ?? [])
    return answer.selected.every((label) => labels.has(label))
  })
}

/** 解析 client-response 的 result.value（严格形状，未知字段忽略）。 */
function parseAnswerPayload(value: unknown): { sessionId: string; answer: AskUserQuestionAnswer } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.sessionId !== 'string') return undefined
  const answer = record.answer
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return undefined
  const answers = (answer as Record<string, unknown>).answers
  if (!Array.isArray(answers)) return undefined
  const parsedAnswers: AskUserQuestionAnswerItem[] = []
  for (const raw of answers) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const row = raw as Record<string, unknown>
    if (typeof row.id !== 'string') return undefined
    if (!Array.isArray(row.selected) || !row.selected.every((label) => typeof label === 'string')) return undefined
    if (row.custom !== undefined && typeof row.custom !== 'string') return undefined
    parsedAnswers.push({
      id: row.id,
      selected: row.selected as string[],
      ...(typeof row.custom === 'string' ? { custom: row.custom } : {}),
    })
  }
  return { sessionId: record.sessionId, answer: { answers: parsedAnswers } }
}

// ------------------------------------------------------------------ 工具

/** B3：把后台作答整理成清晰的用户补充消息（与常规 user/message 格式一致）。 */
export function formatDeferredAnswerMessage(questions: AskUserQuestionItem[], answer: AskUserQuestionAnswer): string {
  const byId = new Map(answer.answers.map((item) => [item.id, item]))
  const lines = ['关于之前的提问，我稍后作答的选择如下：']
  questions.forEach((question, index) => {
    const item = byId.get(question.id)
    const parts: string[] = []
    if (item !== undefined && item.selected.length > 0) parts.push(item.selected.join('、'))
    if (item?.custom !== undefined && item.custom.trim().length > 0) parts.push(item.custom.trim())
    lines.push(`${index + 1}. ${question.question}`)
    lines.push(`   回答：${parts.length > 0 ? parts.join('；') : '（未填写）'}`)
  })
  return lines.join('\n')
}

function questionFailure(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error)
  const code = error instanceof QuestionError ? error.code : 'ASK_FAILED'
  return {
    content: `Error: ${message}`,
    isError: true,
    error: { code, message },
  }
}

/**
 * `ask_user_question` 工具（dsh-tool-ask-user 的 Wexora 版）。
 *
 * sessionId 取值：优先 `args.session_id`（程序化调用），否则取模块级
 * `currentQuestionSession`（主会话接线在 tools.run 入口设置）。
 */
export const QUESTION_TOOL: ToolDefinition = {
  name: 'ask_user_question',
  description:
    'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. ' +
    'Send one or more questions, each with a stable id that will be echoed in the answer. ' +
    'Non-blocking for clarification questions: if deferred, continue with reasonable assumptions instead of waiting, and never re-ask the same question.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      questions: {
        type: 'array',
        description: 'Questions to ask the user before continuing.',
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            id: { type: 'string', description: 'Stable id for this question; echoed in the answer.' },
            question: { type: 'string', description: 'The specific question to ask the user.' },
            header: { type: 'string', description: 'Optional short heading for the question, such as "Confirm" or "Choose Mode".' },
            options: {
              type: 'array',
              description:
                'Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  label: { type: 'string', description: 'Short user-facing option label.' },
                  description: { type: 'string', description: 'One sentence explaining the tradeoff or impact.' },
                },
              },
            },
            multi_select: { type: 'boolean', description: 'Whether the user may select more than one option. Defaults to false.' },
            detail: {
              type: 'string',
              description: 'Optional supporting detail rendered with the question but kept out of option labels.',
            },
            intent: {
              type: 'object',
              description: 'Optional presentation intent; changes rendering only, never the answer encoding.',
              properties: {
                kind: { type: 'string', enum: ['plan-review'] },
                approve: { type: 'string', description: 'The option label that approves the plan in detail.' },
              },
            },
          },
        },
      },
    },
    required: ['questions'],
  },
  run: async (args) => {
    const rawQuestions = args?.questions
    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
      return questionFailure(new QuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS'))
    }
    let questions: AskUserQuestionItem[]
    try {
      questions = normalizeQuestions(rawQuestions)
    } catch (error) {
      return questionFailure(error)
    }
    // 同步读取：主会话接线在 tools.run 入口设置当前会话，这里必须赶在任何 await 之前。
    const argSession = typeof args.session_id === 'string' ? args.session_id.trim() : ''
    const sessionId = argSession.length > 0 ? argSession : getCurrentQuestionSession()
    if (sessionId === undefined) {
      return questionFailure(new QuestionError('ask_user_question requires an active session', 'NO_SESSION'))
    }
    try {
      const outcome = await questionService.askForTool(sessionId, questions)
      if (outcome.kind === 'deferred') {
        // B3：非阻塞语义——模型继续干活，不返回 isError，避免把「等用户」伪装成工具故障。
        const content =
          '用户暂时未作答，提问卡已保留在界面上。请基于合理假设继续完成不依赖该回答的工作（或先做其他独立步骤），不要停下等待，也不要重复调用 ask_user_question 追问同样的问题；用户稍后作答会作为新消息自动送达。'
        return { output: { status: 'deferred', answered: false }, content }
      }
      if (outcome.kind === 'skipped') {
        return {
          output: { status: 'skipped', answered: false },
          content: '用户选择跳过这批问题。请按现有上下文与合理默认值继续推进任务，不要重复追问。',
        }
      }
      const answer = outcome.answer
      // 成功结果与 dsh-tool-ask-user 同款：紧凑 JSON（不含 output 之外的装饰）。
      const output: AskUserQuestionAnswer = {
        answers: answer.answers.map((item) => ({
          id: item.id,
          selected: [...item.selected],
          ...(item.custom === undefined ? {} : { custom: item.custom }),
        })),
      }
      return { output, content: JSON.stringify(output) }
    } catch (error) {
      // 框架的失败文本形如 `Error: ask_user_question was aborted ...`。
      return questionFailure(error)
    }
  },
}
