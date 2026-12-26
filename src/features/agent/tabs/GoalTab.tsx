/**
 * 智能体页 · 目标标签页。
 *
 * 目标是会话级的（框架 `goal` 投影）：`goal.current` 取当前投影，
 * `goal.history` 取 `goal/change` 事件流。写接口（create / edit / pause /
 * resume / complete / clear / block）只回 `{ref}`，投影由 host 推送，
 * 页面通过 `useProjection` 订阅，agent 在对话里改目标时即时刷新。
 */

import React from 'react'
import type {
  AgentHost,
  GoalHistoryEvent,
  GoalPhase,
  GoalProjection,
  GoalRef,
} from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  useProjection,
  type ProjectionFaceResolver,
  type Translate,
} from './shared'
import { formatDateTime } from './format'

export interface GoalTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
  projectionFace?: ProjectionFaceResolver
}

function goalPhaseLabel(t: Translate, phase: GoalPhase): string {
  switch (phase) {
    case 'paused':
      return t('goalPhasePaused')
    case 'blocked':
      return t('goalPhaseBlocked')
    case 'budget-limited':
      return t('goalPhaseBudgetLimited')
    case 'complete':
      return t('goalPhaseComplete')
    default:
      return t('goalPhaseActive')
  }
}

function goalPhaseColor(phase: GoalPhase): string {
  switch (phase) {
    case 'complete':
      return 'var(--wx-success)'
    case 'blocked':
      return 'var(--wx-error)'
    case 'paused':
      return 'var(--wx-label-tertiary)'
    default:
      return 'var(--wx-state-business-primary)'
  }
}

function goalOperationLabel(t: Translate, operation: string): string {
  switch (operation) {
    case 'create':
      return t('goalOperationCreate')
    case 'edit':
      return t('goalOperationEdit')
    case 'pause':
      return t('goalOperationPause')
    case 'resume':
      return t('goalOperationResume')
    case 'complete':
      return t('goalOperationComplete')
    case 'block':
      return t('goalOperationBlock')
    default:
      return t('goalOperationClear')
  }
}

function parseRounds(value: string, t: Translate): number | undefined {
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(t('goalRoundsInvalid'))
  return parsed
}

function formatTime(timestamp: number): string {
  try {
    return formatDateTime(timestamp)
  } catch {
    return ''
  }
}

export function GoalTab(props: GoalTabProps): React.ReactNode {
  const { host, t, sessionId, projectionFace } = props
  const [loaded, setLoaded] = React.useState<GoalProjection | null>(null)
  const [history, setHistory] = React.useState<GoalHistoryEvent[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [objective, setObjective] = React.useState('')
  const [maxRounds, setMaxRounds] = React.useState('')
  const [editing, setEditing] = React.useState(false)
  const [editObjective, setEditObjective] = React.useState('')
  const [editMaxRounds, setEditMaxRounds] = React.useState('')
  const [blocking, setBlocking] = React.useState(false)
  const [blockReason, setBlockReason] = React.useState('')
  const [budgetInput, setBudgetInput] = React.useState('')

  const projected = useProjection<GoalProjection | null>(projectionFace, sessionId, 'goal')
  const current = projected === undefined ? loaded : projected

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setLoaded(null)
      setHistory([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const [projection, events] = await Promise.all([
        host.goalCurrent(sessionId),
        host.goalHistory(sessionId),
      ])
      setLoaded(projection)
      setHistory(events)
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, sessionId, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const run = React.useCallback(async (action: () => Promise<void>, done?: string): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      if (done !== undefined) setNotice(done)
      await load()
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }, [busy, load, t])

  if (sessionId === undefined) {
    return (
      <section className="wx-agent-section">
        <Hint text={t('goalNoSession')} />
      </section>
    )
  }

  const goal = current?.goal
  const ref: GoalRef | undefined = goal === undefined ? undefined : { id: goal.id, revision: goal.revision }

  const createGoal = (): void => {
    void run(async () => {
      const text = objective.trim()
      if (text.length === 0) throw new Error(t('itemRequired'))
      const rounds = parseRounds(maxRounds, t)
      await host.goalCreate({
        sessionId,
        objective: text,
        ...(rounds === undefined ? {} : { maxGoalRounds: rounds }),
      })
      setObjective('')
      setMaxRounds('')
      setCreating(false)
    }, t('goalCreated'))
  }

  const startEdit = (): void => {
    if (goal === undefined) return
    setEditing(true)
    setEditObjective(goal.objective)
    setEditMaxRounds(String(goal.maxGoalRounds))
  }

  const saveEdit = (): void => {
    if (ref === undefined || goal === undefined) return
    void run(async () => {
      const text = editObjective.trim()
      if (text.length === 0) throw new Error(t('titleRequired'))
      const rounds = parseRounds(editMaxRounds, t) ?? goal.maxGoalRounds
      await host.goalEdit({ sessionId, ref, objective: text, maxGoalRounds: rounds })
      setEditing(false)
    }, t('goalUpdated'))
  }

  const transition = (action: 'pause' | 'resume' | 'complete' | 'clear'): void => {
    if (ref === undefined) return
    void run(async () => {
      if (action === 'pause') await host.goalPause({ sessionId, ref })
      else if (action === 'resume') await host.goalResume({ sessionId, ref })
      else if (action === 'complete') await host.goalComplete({ sessionId, ref })
      else await host.goalClear({ sessionId, ref })
    })
  }

  const startBlock = (): void => {
    setBlocking(true)
    setBlockReason('')
  }

  const saveBudget = (raiseAboveUsed: boolean): void => {
    if (ref === undefined || goal === undefined) return
    const trimmed = budgetInput.trim()
    const parsed = trimmed.length > 0 ? Number(trimmed) : NaN
    const minimum = raiseAboveUsed ? goal.tokensUsed + 1 : 1
    const value = trimmed.length === 0 && raiseAboveUsed ? Math.max(minimum, goal.tokensUsed * 2 || 100_000) : parsed
    if (!Number.isSafeInteger(value) || value < minimum) {
      setError(t('goalTokenBudgetInvalid'))
      return
    }
    void run(async () => {
      await host.goalSetBudget({ sessionId, ref, tokenBudget: value })
      setBudgetInput('')
    }, t('goalTokenBudgetSaved'))
  }

  const confirmBlock = (): void => {
    if (ref === undefined) return
    const message = blockReason.trim()
    if (message.length === 0) {
      setError(t('itemRequired'))
      return
    }
    void run(async () => {
      await host.goalBlock({ sessionId, ref, reason: { code: 'user-blocked', message } })
      setBlocking(false)
    }, t('goalBlocked'))
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <div className="wx-agent-toolbar">
          {creating ? (
            <>
              <AgentButton label={t('save')} variant="primary" disabled={busy} onClick={createGoal} />
              <AgentButton label={t('cancel')} onClick={() => setCreating(false)} />
            </>
          ) : (
            <AgentButton label={t('goalCreate')} variant="primary" onClick={() => setCreating(true)} />
          )}
          <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
        </div>
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      {creating && (
        <div className="wx-agent-card">
          <input
            className="wx-agent-field"
            placeholder={t('goalObjectivePlaceholder')}
            value={objective}
            onChange={(event) => setObjective(event.target.value)}
          />
          <input
            className="wx-agent-search"
            style={{ width: 160 }}
            placeholder={t('goalMaxRounds')}
            value={maxRounds}
            onChange={(event) => setMaxRounds(event.target.value)}
          />
        </div>
      )}

      {goal === undefined ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('goalsEmpty')} />
      ) : editing ? (
        <div className="wx-agent-card">
          <input
            className="wx-agent-field"
            value={editObjective}
            onChange={(event) => setEditObjective(event.target.value)}
          />
          <input
            className="wx-agent-search"
            style={{ width: 160 }}
            value={editMaxRounds}
            onChange={(event) => setEditMaxRounds(event.target.value)}
          />
          <div className="wx-agent-toolbar">
            <AgentButton label={t('save')} variant="primary" disabled={busy} onClick={saveEdit} />
            <AgentButton label={t('cancel')} onClick={() => setEditing(false)} />
          </div>
        </div>
      ) : (
        <div className="wx-agent-card">
          <div className="wx-agent-card-head">
            <div className="wx-agent-card-body">
              <h2 className="wx-agent-card-title" title={goal.objective}>{goal.objective}</h2>
              <p className="wx-agent-card-desc">
                {`${t('goalRoundsStarted')}: ${current?.roundsStarted ?? 0} / ${goal.maxGoalRounds}`}
                {goal.blockedReason !== undefined
                  ? ` · ${goal.blockedReason.code}: ${goal.blockedReason.message}`
                  : ''}
              </p>
            </div>
            <StatusChip label={goalPhaseLabel(t, goal.phase)} color={goalPhaseColor(goal.phase)} />
          </div>

          <div className="wx-agent-toolbar">
            {goal.phase === 'active' && (
              <AgentButton label={t('goalPause')} disabled={busy} onClick={() => transition('pause')} />
            )}
            {goal.phase === 'paused' && (
              <>
                <AgentButton label={t('goalResume')} variant="primary" disabled={busy} onClick={() => transition('resume')} />
                <AgentButton label={t('goalComplete')} disabled={busy} onClick={() => transition('complete')} />
              </>
            )}
            {goal.phase === 'blocked' && (
              <AgentButton label={t('goalResume')} disabled={busy} onClick={() => transition('resume')} />
            )}
            {goal.phase === 'budget-limited' && (
              <AgentButton
                label={t('goalRaiseBudgetContinue')}
                variant="primary"
                disabled={busy}
                onClick={() => saveBudget(true)}
              />
            )}
            {goal.phase !== 'complete' && (
              <>
                <AgentButton label={t('goalEdit')} disabled={busy} onClick={startEdit} />
                {goal.phase === 'active' && (
                  <AgentButton label={t('goalBlock')} variant="danger" disabled={busy} onClick={startBlock} />
                )}
                <AgentButton label={t('goalClear')} variant="danger" disabled={busy} onClick={() => transition('clear')} />
              </>
            )}
          </div>

          {goal.phase !== 'complete' && (
            <div className="wx-agent-toolbar" style={{ flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12 }}>
                {t('goalTokenBudgetLabel')}：{goal.tokensUsed.toLocaleString()} /{' '}
                {goal.tokenBudget !== undefined ? goal.tokenBudget.toLocaleString() : '—'}
              </span>
              {goal.tokenBudget !== undefined && goal.tokenBudget > 0 && (
                <progress
                  max={goal.tokenBudget}
                  value={Math.min(goal.tokensUsed, goal.tokenBudget)}
                  style={{ width: 120 }}
                />
              )}
              <input
                className="wx-agent-search"
                style={{ width: 200 }}
                placeholder={t('goalTokenBudgetPlaceholder')}
                value={budgetInput}
                onChange={(event) => setBudgetInput(event.target.value)}
              />
              <AgentButton
                label={t('goalSetBudget')}
                disabled={busy}
                onClick={() => saveBudget(false)}
              />
            </div>
          )}

          {blocking && (
            <div className="wx-agent-toolbar">
              <input
                className="wx-agent-search"
                style={{ flex: 1, width: 'auto' }}
                placeholder={t('goalBlockReasonPlaceholder')}
                value={blockReason}
                onChange={(event) => setBlockReason(event.target.value)}
              />
              <AgentButton label={t('confirm')} variant="danger" disabled={busy} onClick={confirmBlock} />
              <AgentButton label={t('cancel')} onClick={() => setBlocking(false)} />
            </div>
          )}
        </div>
      )}

      <div className="wx-agent-section-head" style={{ marginTop: 6 }}>
        <h3 className="wx-agent-card-title">{t('goalHistory')}</h3>
      </div>
      {history.length === 0 ? (
        <EmptyState text={t('goalHistoryEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {history.map((event) => {
            const operation = String(event.data.operation ?? 'clear')
            const objectiveText =
              typeof event.data.goal === 'object' && event.data.goal !== null
                ? String((event.data.goal as Record<string, unknown>).objective ?? '')
                : ''
            return (
              <div key={`${event.seq}-${event.time}`} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">
                    {objectiveText.length > 0 ? objectiveText : operation}
                  </span>
                  <span className="wx-agent-row-meta">{formatTime(event.time)}</span>
                </div>
                <StatusChip label={goalOperationLabel(t, operation)} color="var(--wx-label-tertiary)" />
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
