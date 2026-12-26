/**
 * B3：增强非阻塞提问卡（遮蔽官方普通提问卡；plan-review 计划审批仍交回官方卡片）。
 *
 * 相对官方卡新增：
 *   - 草稿按 sessionId + carrier key 持久到 sessionStorage，切会话 / 折叠 / 刷新不丢；
 *   - 「跳过全部」：后端 `question.skip` 立即让模型带非错误默认值继续，不用取消工具；
 *   - 「后台作答，先继续干活」：后端 `question.defer` 释放工具，卡片保留可稍后作答，
 *     稍后提交后服务端把答案作为补充用户消息送回会话；
 *   - 非阻塞语义标签与进度提示，视觉与 B2 审批卡同源。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc } from './rpc-bridge'
import {
  buildQuestionAnswerValue,
  clearQuestionDraft,
  entryFor,
  missingQuestionIds,
  questionDraftStorageKey,
  readQuestionDraft,
  rpcIdFromWaitKey,
  selectQuestionForCard,
  splitRecommendLabel,
  writeQuestionDraft,
  type QuestionDraftMap,
  type QuestionItemLike,
} from './question-card-utils'

export { selectQuestionForCard }

export const NEEDS_ME_CHANGED_EVENT = 'wexora:needs-me-changed'

export function notifyNeedsMeChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(NEEDS_ME_CHANGED_EVENT))
}

interface QuestionWaitCarrier {
  key: string
  sessionId: string
  payload: { questions: QuestionItemLike[] }
  respond: (result: {
    ok: boolean
    value?: unknown
    error?: { code: string; message: string; details?: Record<string, unknown> }
  }) => Promise<{ accepted: boolean; reason?: string }>
}

interface QuestionCardProps {
  matched: QuestionWaitCarrier
}

function initialDraft(sessionId: string, matched: QuestionWaitCarrier): QuestionDraftMap {
  return readQuestionDraft(questionDraftStorageKey(sessionId, matched.key), matched.payload.questions)
}

export function WexoraQuestionCard({ matched }: QuestionCardProps): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const sessionId = matched.sessionId
  const questions = matched.payload.questions
  const rpcId = React.useMemo(() => rpcIdFromWaitKey(matched.key), [matched.key])
  const storageKey = React.useMemo(() => questionDraftStorageKey(sessionId, matched.key), [sessionId, matched.key])

  const [draft, setDraft] = React.useState<QuestionDraftMap>(() => initialDraft(sessionId, matched))
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState('')
  const [missingIds, setMissingIds] = React.useState<string[]>([])
  const [detached, setDetached] = React.useState(false)

  React.useEffect(() => {
    setDraft(initialDraft(sessionId, matched))
    setError('')
    setMissingIds([])
    setDetached(false)
  }, [sessionId, matched.key, storageKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // 同步服务端 detached 状态（例如另一个端点了「后台作答」）。
  React.useEffect(() => {
    let cancelled = false
    const sync = (): void => {
      callRpc('needsMe.list', {})
        .then((raw) => {
          if (cancelled) return
          const rows = (raw as { items?: Array<{ kind?: string; rpcId?: string; detached?: boolean }> })?.items ?? []
          const found = rows.find((row) => row.kind === 'question' && row.rpcId === rpcId)
          if (found !== undefined) setDetached(found.detached === true)
        })
        .catch(() => undefined)
    }
    sync()
    window.addEventListener(NEEDS_ME_CHANGED_EVENT, sync)
    return () => {
      cancelled = true
      window.removeEventListener(NEEDS_ME_CHANGED_EVENT, sync)
    }
  }, [rpcId])

  const updateQuestionDraft = (id: string, patch: Partial<{ selected: string[]; custom: string }>): void => {
    setDraft((prev) => {
      const current = entryFor(prev, id)
      const next: QuestionDraftMap = {
        ...prev,
        [id]: {
          selected: patch.selected ?? current.selected,
          custom: patch.custom ?? current.custom,
        },
      }
      writeQuestionDraft(storageKey, next)
      return next
    })
    if (missingIds.includes(id)) setMissingIds((prev) => prev.filter((item) => item !== id))
    if (error.length > 0) setError('')
  }

  const toggleOption = (question: QuestionItemLike, label: string): void => {
    const current = entryFor(draft, question.id)
    if (question.multiSelect === true) {
      const selected = current.selected.includes(label)
        ? current.selected.filter((item) => item !== label)
        : [...current.selected, label]
      updateQuestionDraft(question.id, { selected })
    } else {
      // 单选点同一项取消选择；选选项时清空自定义文本以保持协议互斥。
      const selected = current.selected.includes(label) ? [] : [label]
      updateQuestionDraft(question.id, { selected, custom: '' })
    }
  }

  const submit = async (): Promise<void> => {
    if (submitting) return
    const missing = missingQuestionIds(questions, draft)
    if (missing.length > 0) {
      setMissingIds(missing)
      setError(translate(WEXORA_CHAT_NS, 'p0QuestionsUnansweredAnswerThem', { p0: (missing.length) }))
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const value = buildQuestionAnswerValue(sessionId, questions, draft)
      const receipt = await matched.respond({ ok: true, value })
      if (receipt !== undefined && receipt.accepted === false) {
        throw new Error('该提问已被处理或已失效')
      }
      clearQuestionDraft(storageKey)
      notifyNeedsMeChanged()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }

  const skipAll = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setError('')
    try {
      await callRpc('question.skip', { sessionId, rpcId })
      clearQuestionDraft(storageKey)
      notifyNeedsMeChanged()
    } catch (cause) {
      setError(translate(WEXORA_CHAT_NS, 'failedToSkipP0', { p0: (cause instanceof Error ? cause.message : String(cause)) }))
    } finally {
      setSubmitting(false)
    }
  }

  const deferToBackground = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setError('')
    try {
      writeQuestionDraft(storageKey, draft)
      await callRpc('question.defer', { sessionId, rpcId })
      setDetached(true)
      notifyNeedsMeChanged()
    } catch (cause) {
      setError(translate(WEXORA_CHAT_NS, 'failedToSwitchToBackground', { p0: (cause instanceof Error ? cause.message : String(cause)) }))
    } finally {
      setSubmitting(false)
    }
  }

  const answeredCount = questions.filter((q) => missingQuestionIds([q], draft).length === 0).length

  return (
    <div className="wx-qcard" data-wx-question-card data-q-rpc-id={rpcId} onKeyDown={(e) => e.stopPropagation()}>
      <div className="wx-qcard__card">
        <div className="wx-qcard__strip">
          <span className="wx-qcard__dot" aria-hidden="true" />
          <span className="wx-qcard__title">{detached ? tUi('backgroundQuestionAwaitingYourAnswer') : tUi('additionalInfoNeeded')}</span>
          <span className="wx-qcard__badge">{tUi('nonBlocking')}</span>
          <span className="wx-qcard__spacer" />
          <span className="wx-qcard__draftnote">{tUi('draftAutoSaved')}</span>
        </div>

        <div className="wx-qcard__body">
          {detached && (
            <div className="wx-qcard__banner">
              {tUi('theAgentKeptWorkingInstead')}</div>
          )}
          {questions.map((q, index) => {
            const entry = entryFor(draft, q.id)
            const isMissing = missingIds.includes(q.id)
            return (
              <div key={q.id} className="wx-qcard__q" data-qid={q.id} data-missing={isMissing || undefined}>
                <div className="wx-qcard__qhead">
                  <span className="wx-qcard__qindex">{index + 1}</span>
                  <span className="wx-qcard__qtitle">{q.question}</span>
                  {q.multiSelect === true && <span className="wx-qcard__multi">{tUi('multiSelect')}</span>}
                </div>
                {q.header !== undefined && <div className="wx-qcard__qheader">{q.header}</div>}
                {q.detail !== undefined && <div className="wx-qcard__qdetail">{q.detail}</div>}

                {(q.options?.length ?? 0) > 0 && (
                  <div className="wx-qcard__options">
                    {q.options!.map((option) => {
                      const parsed = splitRecommendLabel(option.label)
                      const selected = entry.selected.includes(option.label)
                      return (
                        <button
                          key={option.label}
                          type="button"
                          className="wx-qcard__opt"
                          data-selected={selected || undefined}
                          data-multi={q.multiSelect === true || undefined}
                          disabled={submitting}
                          onClick={() => toggleOption(q, option.label)}
                        >
                          <span className="wx-qcard__optmark" aria-hidden="true">{selected ? '✓' : ''}</span>
                          <span className="wx-qcard__optbody">
                            <span className="wx-qcard__optlabel">
                              {parsed.text}
                              {parsed.recommended && <span className="wx-qcard__rec">{tUi('recommended')}</span>}
                            </span>
                            {option.description !== undefined && option.description.length > 0 && (
                              <span className="wx-qcard__optdesc">{option.description}</span>
                            )}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}

                <input
                  className="wx-qcard__input"
                  type="text"
                  value={entry.custom}
                  disabled={submitting}
                  placeholder={
                    (q.options?.length ?? 0) > 0
                      ? q.multiSelect === true
                        ? tUi('customNoteCanBeSubmitted')
                        : tUi('customAnswerOverridesRadioSelection')
                      : tUi('typeYourAnswer')
                  }
                  onChange={(e) => {
                    const value = e.target.value
                    updateQuestionDraft(q.id, {
                      custom: value,
                      ...(q.multiSelect !== true && value.trim().length > 0 ? { selected: [] } : {}),
                    })
                  }}
                />
              </div>
            )
          })}
          {error.length > 0 && <div className="wx-qcard__error">{error}</div>}
        </div>

        <div className="wx-qcard__foot">
          <span className="wx-qcard__progress">{tUi('answered')}{' '}{answeredCount}/{questions.length}</span>
          <span className="wx-qcard__spacer" />
          <P.Button variant="outline" disabled={submitting} onClick={() => void skipAll()}>
            {tUi('skipAll')}</P.Button>
          {!detached && (
            <P.Button
              variant="outline"
              disabled={submitting}
              title={tUi('letTheAgentContinueNow')}
              onClick={() => void deferToBackground()}
            >
              {tUi('answerLater')}</P.Button>
          )}
          <P.Button variant="primary" disabled={submitting} onClick={() => void submit()}>
            {submitting ? tUi('submitting') : detached ? tUi('sendAnswerToAgent') : tUi('submitAnswer')}
          </P.Button>
        </div>
      </div>
    </div>
  )
}

export function registerQuestionCard(ctx: Context): void {
  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        select: selectQuestionForCard as never,
        // 官方 QuestionComposer 默认 priority 0；-1 稳定遮蔽，plan-review 时本 select 返回 null 自动回落官方。
        priority: -1,
      },
      WexoraQuestionCard as never,
    ),
  )
}
