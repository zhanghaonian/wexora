/**
 * Plan 审批卡（认领带 `intent: { kind: 'plan-review' }` 的提问，遮蔽官方 PlanReviewPanel；
 * 官方 `WexoraQuestionCard` 对 plan-review 本就返回 null，两者无冲突）。
 *
 * 能力：
 *   - 预览（WexoraMarkdown 富文本）/ 编辑 Markdown（支持 Tab 缩进、草稿持久化）/ 逐行批注（`+` 批注）三视图；
 *   - 执行模式三选一：逐步审阅执行 / 自动执行 / Goal 循环（可配最大轮次）；
 *   - 「按意见修订」以 `selected: [] + custom` 回执（协议允许）把行级批注与修改稿发回当前回合，
 *     模型修订后重新调用 plan_mode 弹新版卡，提案保持 pending、写门禁不松；
 *   - 「批准」先调 `plan.reviewSave` 把新 Markdown 同步成执行条目并落盘 `.wexora/plans/<id>.md`，
 *     再经 carrier `matched.respond` 回批准标签，工具在同一回合继续执行。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc } from './rpc-bridge'
import { notifyNeedsMeChanged } from './question-card'
import { rpcIdFromWaitKey, type QuestionItemLike } from './question-card-utils'
import { WexoraMarkdown } from './wexora-markdown'
import {
  PLAN_EXECUTION_OPTIONS,
  approveLabelForMode,
  buildRevisionFeedback,
  clearPlanDraft,
  commentableLines,
  planDraftStorageKey,
  readPlanDraft,
  selectPlanReviewForCard,
  writePlanDraft,
  type PlanAnnotation,
  type PlanCardDraft,
  type PlanExecutionMode,
} from './plan-review-utils'

export { selectPlanReviewForCard }

interface PlanReviewCarrier {
  key: string
  sessionId: string
  payload: { questions: QuestionItemLike[] }
  respond: (result: {
    ok: boolean
    value?: unknown
    error?: { code: string; message: string; details?: Record<string, unknown> }
  }) => Promise<{ accepted: boolean; reason?: string }>
}

interface PlanReviewCardProps {
  matched: PlanReviewCarrier
}

interface ReviewContextResponse {
  found?: boolean
  proposal?: { id: string }
  markdown?: string
  mode?: PlanExecutionMode
  maxGoalRounds?: number
}

interface ReviewSaveResponse {
  markdown?: string
  savedFile?: string | null
  itemCount?: number
}

let commentSeq = 0
function nextCommentId(): string {
  commentSeq += 1
  return `pa-${Date.now().toString(36)}-${commentSeq}`
}

export function WexoraPlanReviewCard({ matched }: PlanReviewCardProps): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const sessionId = matched.sessionId
  const question = React.useMemo(
    () => matched.payload.questions.find((q) => q.intent?.kind === 'plan-review') ?? matched.payload.questions[0]!,
    [matched.payload.questions],
  )
  const approveLabel = question.intent?.approve ?? question.options?.[0]?.label ?? '批准并执行'
  const declineLabel = question.options?.find((option) => option.label !== approveLabel)?.label ?? '拒绝'
  const initialMarkdown = question.detail ?? ''
  const rpcId = React.useMemo(() => rpcIdFromWaitKey(matched.key), [matched.key])
  const storageKey = React.useMemo(() => planDraftStorageKey(sessionId, matched.key), [sessionId, matched.key])

  const [draft, setDraft] = React.useState<PlanCardDraft>(() => readPlanDraft(storageKey, initialMarkdown))
  const [baseMarkdown, setBaseMarkdown] = React.useState(initialMarkdown)
  const [proposalId, setProposalId] = React.useState<string | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [savingDraft, setSavingDraft] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [activeLine, setActiveLine] = React.useState<number | null>(null)
  const [commentText, setCommentText] = React.useState('')
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)

  React.useEffect(() => {
    writePlanDraft(storageKey, draft)
  }, [storageKey, draft])

  // 定位后端提案并同步最新 Markdown（用户本地已有未保存修改时不覆盖其编辑）。
  React.useEffect(() => {
    let cancelled = false
    callRpc('plan.reviewContext', { sessionId, rpcId })
      .then((raw) => {
        if (cancelled) return
        const res = raw as ReviewContextResponse | undefined
        if (res?.found !== true || res.proposal === undefined) return
        setProposalId(res.proposal.id)
        setDraft((prev) => {
          const serverMarkdown = typeof res.markdown === 'string' && res.markdown.trim().length > 0 ? res.markdown : prev.markdown
          const canTakeServerMarkdown = prev.markdown.trim() === initialMarkdown.trim()
          if (canTakeServerMarkdown) setBaseMarkdown(serverMarkdown)
          return {
            ...prev,
            markdown: canTakeServerMarkdown ? serverMarkdown : prev.markdown,
            mode: prev.mode === 'auto' && prev.maxGoalRounds === 20 && (res.mode ?? 'auto') !== 'auto' ? (res.mode as PlanExecutionMode) : prev.mode,
            maxGoalRounds: typeof res.maxGoalRounds === 'number' ? res.maxGoalRounds : prev.maxGoalRounds,
          }
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [sessionId, rpcId, initialMarkdown])

  const updateDraft = (patch: Partial<PlanCardDraft>): void => {
    setDraft((prev) => ({ ...prev, ...patch }))
    if (error.length > 0) setError('')
    if (notice.length > 0) setNotice('')
  }

  const dirty = draft.markdown.trim() !== baseMarkdown.trim()
  const canRevise = draft.annotations.length > 0 || draft.extraNote.trim().length > 0 || dirty

  const addAnnotation = (line: number, lineText: string): void => {
    const text = commentText.trim()
    if (text.length === 0) return
    const entry: PlanAnnotation = { id: nextCommentId(), line, excerpt: lineText.slice(0, 80), text }
    setDraft((prev) => ({ ...prev, annotations: [...prev.annotations, entry] }))
    if (error.length > 0) setError('')
    setCommentText('')
    setActiveLine(null)
  }

  const saveDraftOnly = async (): Promise<void> => {
    if (proposalId === null || savingDraft) return
    setSavingDraft(true)
    setError('')
    try {
      const res = (await callRpc('plan.reviewSave', {
        sessionId,
        proposalId,
        markdown: draft.markdown,
        mode: draft.mode,
        maxGoalRounds: draft.maxGoalRounds,
      })) as ReviewSaveResponse | undefined
      setBaseMarkdown(res?.markdown ?? draft.markdown)
      setNotice(
        res?.savedFile !== null && typeof res?.savedFile === 'string'
          ? `已同步 ${res?.itemCount ?? ''} 个步骤并保存到 .wexora/plans/`
          : `已同步 ${res?.itemCount ?? ''} 个步骤到计划提案`,
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingDraft(false)
    }
  }

  const submitApprove = async (): Promise<void> => {
    if (submitting) return
    if (draft.markdown.trim().length === 0) {
      setError(translate(WEXORA_CHAT_NS, 'planMarkdownCannotBeEmpty'))
      return
    }
    setSubmitting(true)
    setError('')
    try {
      if (proposalId !== null) {
        // 先落盘并同步条目；若提案已被外部处理则停下报错，避免批准到旧计划。
        await callRpc('plan.reviewSave', {
          sessionId,
          proposalId,
          markdown: draft.markdown,
          mode: draft.mode,
          maxGoalRounds: draft.maxGoalRounds,
        })
      }
      const receipt = await matched.respond({
        ok: true,
        value: {
          sessionId,
          answer: { answers: [{ id: question.id, selected: [approveLabel] }] },
        },
      })
      if (receipt && receipt.accepted === false) {
        throw new Error('提交未被接收（计划可能已处理），请刷新会话状态')
      }
      clearPlanDraft(storageKey)
      notifyNeedsMeChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSubmitting(false)
    }
  }

  const submitRevision = async (): Promise<void> => {
    if (submitting || !canRevise) return
    const feedback = buildRevisionFeedback({
      annotations: draft.annotations,
      extraNote: draft.extraNote,
      markdown: draft.markdown,
      originalMarkdown: baseMarkdown,
    })
    setSubmitting(true)
    setError('')
    try {
      const receipt = await matched.respond({
        ok: true,
        value: {
          sessionId,
          // 单选协议下 custom 与 selected 互斥：selected 空数组 + custom 非空合法。
          answer: { answers: [{ id: question.id, selected: [], custom: feedback }] },
        },
      })
      if (receipt && receipt.accepted === false) {
        throw new Error('修订意见未被接收，请重试')
      }
      clearPlanDraft(storageKey)
      notifyNeedsMeChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSubmitting(false)
    }
  }

  const submitDecline = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setError('')
    try {
      const receipt = await matched.respond({
        ok: true,
        value: { sessionId, answer: { answers: [{ id: question.id, selected: [declineLabel] }] } },
      })
      if (receipt && receipt.accepted === false) throw new Error('提交未被接收，请重试')
      clearPlanDraft(storageKey)
      notifyNeedsMeChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSubmitting(false)
    }
  }

  const postpone = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    try {
      await matched.respond({ ok: false, error: { code: 'cancelled', message: 'postponed by user' } })
      notifyNeedsMeChanged()
    } catch {
      setSubmitting(false)
    }
  }

  const lines = React.useMemo(() => commentableLines(draft.markdown), [draft.markdown])

  return (
    <div
      className="wx-planrev"
      data-wx-question-card
      data-q-rpc-id={rpcId}
      data-plan-review-key={matched.key}
      onKeyDown={(e) => {
        // 防止 textarea / input 按键冒泡触发底部 Composer 的发送或快捷键。
        e.stopPropagation()
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault()
          void submitApprove()
        }
      }}
    >
      <div className="wx-planrev__card">
        <div className="wx-planrev__strip">
          <span className="wx-planrev__dot" aria-hidden="true" />
          <span className="wx-planrev__title">{tUi('planReview')}</span>
          <span className="wx-planrev__subtitle" title={question.question}>
            {question.question}
          </span>
          {dirty && <span className="wx-planrev__badge" data-tone="edit">{tUi('modified')}</span>}
          {draft.annotations.length > 0 && (
            <span className="wx-planrev__badge" data-tone="comment">{draft.annotations.length} {tUi('comments2')}</span>
          )}
          <span className="wx-planrev__spacer" />
          <div className="wx-planrev__tabs" role="tablist" aria-label={tUi('planViewMode')}>
            <button
              type="button"
              className="wx-planrev__tab"
              data-active={draft.tab === 'preview' || undefined}
              disabled={submitting}
              onClick={() => updateDraft({ tab: 'preview' })}
            >
              {tUi('preview')}</button>
            <button
              type="button"
              className="wx-planrev__tab"
              data-active={draft.tab === 'edit' || undefined}
              disabled={submitting}
              onClick={() => updateDraft({ tab: 'edit' })}
            >
              {tUi('editMarkdown')}</button>
            <button
              type="button"
              className="wx-planrev__tab"
              data-active={draft.tab === 'annotate' || undefined}
              disabled={submitting}
              onClick={() => updateDraft({ tab: 'annotate' })}
            >
              {tUi('lineComments')}{draft.annotations.length > 0 ? ` (${draft.annotations.length})` : ''}
            </button>
          </div>
          <button type="button" className="wx-planrev__later" disabled={submitting} onClick={() => void postpone()}>
            {tUi('decideLater')}</button>
        </div>

        <div className="wx-planrev__body">
          {draft.tab === 'preview' && (
            <div className="wx-planrev__preview">
              <WexoraMarkdown text={draft.markdown} sessionId={sessionId} />
            </div>
          )}

          {draft.tab === 'edit' && (
            <div className="wx-planrev__editwrap">
              <textarea
                ref={textareaRef}
                className="wx-planrev__editor"
                rows={15}
                spellCheck={false}
                value={draft.markdown}
                disabled={submitting}
                onChange={(e) => updateDraft({ markdown: e.target.value })}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Tab' && textareaRef.current !== null) {
                    e.preventDefault()
                    const el = textareaRef.current
                    const start = el.selectionStart
                    const end = el.selectionEnd
                    const next = `${draft.markdown.slice(0, start)}  ${draft.markdown.slice(end)}`
                    updateDraft({ markdown: next })
                    requestAnimationFrame(() => {
                      el.selectionStart = el.selectionEnd = start + 2
                    })
                  }
                }}
              />
              <div className="wx-planrev__editfoot">
                <span>{tUi('onApprovalItemidsAreRegenerated')}</span>
                <span className="wx-planrev__spacer" />
                {dirty && (
                  <button
                    type="button"
                    className="wx-approval__mini"
                    disabled={submitting}
                    onClick={() => updateDraft({ markdown: baseMarkdown })}
                  >
                    {tUi('restoreOriginal')}</button>
                )}
              </div>
            </div>
          )}

          {draft.tab === 'annotate' && (
            <div className="wx-planrev__lines">
              <div className="wx-planrev__linetip">{tUi('clickAtTheEndOf')}</div>
              {lines.map(({ line, text }) => {
                const rowComments = draft.annotations.filter((c) => c.line === line)
                return (
                  <React.Fragment key={line}>
                    <div className="wx-planrev__line">
                      <span className="wx-planrev__lineno">{line}</span>
                      <code className="wx-planrev__linetext">{text}</code>
                      <button
                        type="button"
                        className="wx-planrev__addbtn"
                        title={tUi('commentOnLine')}
                        disabled={submitting}
                        onClick={() => {
                          setActiveLine(activeLine === line ? null : line)
                          setCommentText('')
                        }}
                      >
                        +
                      </button>
                    </div>
                    {rowComments.map((item) => (
                      <div key={item.id} className="wx-planrev__comment">
                        <span className="wx-planrev__commenttag">L{item.line}</span>
                        <span className="wx-planrev__commentbody">{item.text}</span>
                        <button
                          type="button"
                          className="wx-planrev__commentdel"
                          disabled={submitting}
                          onClick={() => updateDraft({ annotations: draft.annotations.filter((c) => c.id !== item.id) })}
                        >
                          {tUi('delete')}</button>
                      </div>
                    ))}
                    {activeLine === line && (
                      <div className="wx-planrev__commenteditor">
                        <input
                          autoFocus
                          className="wx-planrev__commentinput"
                          type="text"
                          placeholder={tUi('feedbackForLineP0Enter', { p0: (line) })}
                          value={commentText}
                          onChange={(e) => setCommentText(e.target.value)}
                          onKeyDown={(e) => {
                            e.stopPropagation()
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              addAnnotation(line, text)
                            } else if (e.key === 'Escape') {
                              setActiveLine(null)
                              setCommentText('')
                            }
                          }}
                        />
                        <P.Button size="sm" variant="primary" disabled={commentText.trim().length === 0} onClick={() => addAnnotation(line, text)}>
                          {tUi('add')}</P.Button>
                        <P.Button size="sm" variant="outline" onClick={() => setActiveLine(null)}>
                          {tUi('cancel')}</P.Button>
                      </div>
                    )}
                  </React.Fragment>
                )
              })}
            </div>
          )}

          <div className="wx-planrev__modes">
            <div className="wx-planrev__modelabel">
              {tUi('executionMode')}<span className="wx-planrev__modespacer" />
              {proposalId !== null && (
                <button
                  type="button"
                  className="wx-approval__mini"
                  disabled={savingDraft || submitting}
                  title={tUi('saveCurrentMarkdownAndExecution')}
                  onClick={() => void saveDraftOnly()}
                >
                  {savingDraft ? tUi('saving') : tUi('saveDraftToDisk')}
                </button>
              )}
            </div>
            <div className="wx-planrev__modegrid">
              {PLAN_EXECUTION_OPTIONS.map((option) => {
                const selected = draft.mode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    className="wx-planrev__modeopt"
                    data-selected={selected || undefined}
                    disabled={submitting}
                    onClick={() => updateDraft({ mode: option.value })}
                  >
                    <span className="wx-planrev__modeopt-head">
                      <span className="wx-planrev__modeopt-mark">{selected ? '●' : '○'}</span>
                      {option.title}
                    </span>
                    <span className="wx-planrev__modeopt-desc">{option.shortDesc}</span>
                  </button>
                )
              })}
            </div>
            {draft.mode === 'goal' && (
              <div className="wx-planrev__goalrow">
                <span>{tUi('goalMaxAutoLoopRounds')}</span>
                <input
                  type="number"
                  min={1}
                  max={256}
                  className="wx-planrev__rounds"
                  value={draft.maxGoalRounds}
                  disabled={submitting}
                  onChange={(e) => {
                    const n = Number(e.target.value)
                    updateDraft({ maxGoalRounds: Number.isFinite(n) && n > 0 ? Math.min(256, Math.floor(n)) : 1 })
                  }}
                />
                <span className="wx-planrev__goalhint">{tUi('keepIteratingWithinTheRound')}</span>
              </div>
            )}
          </div>

          <input
            type="text"
            className="wx-planrev__note"
            value={draft.extraNote}
            disabled={submitting}
            placeholder={tUi('extraRevisionNotesOptionalSent')}
            onChange={(e) => updateDraft({ extraNote: e.target.value })}
          />

          {notice.length > 0 && <div className="wx-planrev__notice">{notice}</div>}
          {error.length > 0 && <div className="wx-planrev__error">{error}</div>}
        </div>

        <div className="wx-planrev__foot">
          <P.Button variant="outline" disabled={submitting} onClick={() => void submitDecline()}>
            {tUi('rejectPlan')}</P.Button>
          <span className="wx-planrev__footspacer" />
          <P.Button
            variant="outline"
            disabled={submitting || !canRevise}
            title={canRevise ? tUi('sendLineCommentsExtraNotes') : tUi('addCommentsRevisionNotesOr')}
            onClick={() => void submitRevision()}
          >
            {tUi('reviseWithFeedback')}{draft.annotations.length > 0 ? ` (${draft.annotations.length})` : ''}
          </P.Button>
          <P.Button variant="primary" disabled={submitting} onClick={() => void submitApprove()}>
            {submitting ? tUi('submitting') : approveLabelForMode(draft.mode) || approveLabel}
          </P.Button>
        </div>
      </div>
    </div>
  )
}

export function registerPlanReviewCard(ctx: Context): void {
  ctx.slots.inject('conversation.composer', () =>
    ctx.slots.register(
      {
        name: 'conversation.composer',
        select: selectPlanReviewForCard as never,
        // 官方 QuestionComposer priority 0，普通提问卡 -1；计划卡 -2 先认领 plan-review。
        priority: -2,
      },
      WexoraPlanReviewCard as never,
    ),
  )
}
