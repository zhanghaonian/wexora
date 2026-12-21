/**
 * 智能体页 · 计划标签页。
 *
 * 计划是会话级的：`plan.current` 取最新一份提案（含事项），`plan.history`
 * 取事件流（`plan/start` / `plan/end`）用于历史列表。状态机 pending →
 * approved / rejected / cancelled，只有 pending 的提案能增删改事项。
 */

import React from 'react'
import type { AgentHost, PlanHistoryEvent, PlanItemStatus, PlanProjection } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  IconButton,
  StatusChip,
  messageOf,
  planItemStatusLabel,
  planStatusColor,
  planStatusLabel,
  useProjection,
  type ProjectionFaceResolver,
  type Translate,
} from './shared'

export interface PlansTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
  projectionFace?: ProjectionFaceResolver
}

const ITEM_STATUSES: PlanItemStatus[] = ['pending', 'in_progress', 'completed', 'blocked']

interface HistoryRow {
  id: string
  title: string
  summary: string
  status: string
  time: number
}

/** 从 `plan.history` 事件流还原历史提案（start 建、end 收束）。 */
function historyRows(events: PlanHistoryEvent[]): HistoryRow[] {
  const rows = new Map<string, HistoryRow>()
  for (const event of events) {
    if (event.type === 'plan/start') {
      const id = String(event.data.proposalId ?? '')
      if (id.length === 0) continue
      rows.set(id, {
        id,
        title: String(event.data.title ?? ''),
        summary: String(event.data.summary ?? ''),
        status: String(event.data.status ?? 'pending'),
        time: event.time,
      })
    } else if (event.type === 'plan/end') {
      const row = rows.get(String(event.data.proposalId ?? ''))
      if (row !== undefined) row.status = String(event.data.status ?? row.status)
    }
  }
  return [...rows.values()].reverse()
}

export function PlansTab(props: PlansTabProps): React.ReactNode {
  const { host, t, sessionId, projectionFace } = props
  const [loadedPlan, setLoadedPlan] = React.useState<PlanProjection | null>(null)
  const [history, setHistory] = React.useState<PlanHistoryEvent[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [title, setTitle] = React.useState('')
  const [summary, setSummary] = React.useState('')
  const [itemsText, setItemsText] = React.useState('')
  const [itemContent, setItemContent] = React.useState('')
  const [editing, setEditing] = React.useState<string | null>(null)
  const [editContent, setEditContent] = React.useState('')
  const [editNote, setEditNote] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setLoadedPlan(null)
      setHistory([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const [projection, events] = await Promise.all([
        host.planCurrent(sessionId),
        host.planHistory(sessionId),
      ])
      setLoadedPlan(projection)
      setHistory(events)
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, sessionId, t])

  // 会话投影优先：agent 在对话里改计划时，这里即时跟着变。
  const projected = useProjection<PlanProjection | null>(projectionFace, sessionId, 'plan')
  const plan = projected === undefined ? loadedPlan : projected

  React.useEffect(() => {
    void load()
  }, [load])

  const run = React.useCallback(async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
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
        <Hint text={t('planNoSession')} />
      </section>
    )
  }

  const rows = historyRows(history)
  const current = plan?.proposal
  const open = current?.status === 'pending'

  const createPlan = (): void => {
    void run(async () => {
      const trimmed = title.trim()
      if (trimmed.length === 0) throw new Error(t('titleRequired'))
      const items = itemsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((content) => ({ content }))
      await host.planStart({ sessionId, title: trimmed, summary: summary.trim(), items })
      setTitle('')
      setSummary('')
      setItemsText('')
      setCreating(false)
    })
  }

  const addItem = (): void => {
    if (current === undefined) return
    void run(async () => {
      const content = itemContent.trim()
      if (content.length === 0) throw new Error(t('itemRequired'))
      await host.planAddItem({ sessionId, proposalId: current.id, content })
      setItemContent('')
    })
  }

  const changeItemStatus = (itemId: string, status: PlanItemStatus): void => {
    if (current === undefined) return
    void run(async () => {
      await host.planUpdateItem({ sessionId, proposalId: current.id, itemId, status })
    })
  }

  const removeItem = (itemId: string): void => {
    if (current === undefined) return
    void run(async () => {
      await host.planRemoveItem({ sessionId, proposalId: current.id, itemId })
    })
  }

  const startEdit = (itemId: string, content: string, note: string | undefined): void => {
    setEditing(itemId)
    setEditContent(content)
    setEditNote(note ?? '')
  }

  const saveEdit = (itemId: string): void => {
    if (current === undefined) return
    void run(async () => {
      const content = editContent.trim()
      if (content.length === 0) throw new Error(t('itemRequired'))
      const note = editNote.trim()
      await host.planUpdateItem({
        sessionId,
        proposalId: current.id,
        itemId,
        content,
        ...(note.length === 0 ? {} : { note }),
      })
      setEditing(null)
    })
  }

  const closePlan = (action: 'approve' | 'reject' | 'cancel'): void => {
    if (current === undefined) return
    void run(async () => {
      if (action === 'approve') await host.planApprove({ sessionId, proposalId: current.id })
      else if (action === 'reject') await host.planReject({ sessionId, proposalId: current.id })
      else await host.planCancel({ sessionId, proposalId: current.id })
    })
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <div className="wx-agent-toolbar">
          {creating ? (
            <>
              <AgentButton label={t('save')} variant="primary" disabled={busy} onClick={createPlan} />
              <AgentButton label={t('cancel')} onClick={() => setCreating(false)} />
            </>
          ) : (
            <AgentButton label={t('planCreate')} variant="primary" onClick={() => setCreating(true)} />
          )}
          <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
        </div>
      </div>

      <ErrorText text={error} />

      {creating && (
        <div className="wx-agent-card">
          <input
            className="wx-agent-field"
            placeholder={t('planTitlePlaceholder')}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <input
            className="wx-agent-field"
            placeholder={t('planSummaryPlaceholder')}
            value={summary}
            onChange={(event) => setSummary(event.target.value)}
          />
          <textarea
            className="wx-agent-field wx-agent-textarea"
            placeholder={t('planItemsPlaceholder')}
            value={itemsText}
            onChange={(event) => setItemsText(event.target.value)}
          />
        </div>
      )}

      {current === undefined ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('plansEmpty')} />
      ) : (
        <div className="wx-agent-card">
          <div className="wx-agent-card-head">
            <div className="wx-agent-card-body">
              <h2 className="wx-agent-card-title" title={current.title}>{current.title}</h2>
              {current.summary.length > 0 && (
                <p className="wx-agent-card-desc" title={current.summary}>{current.summary}</p>
              )}
            </div>
            <StatusChip label={planStatusLabel(t, current.status)} color={planStatusColor(current.status)} />
          </div>

          {open && (
            <div className="wx-agent-toolbar">
              <AgentButton label={t('planApprove')} variant="primary" disabled={busy} onClick={() => closePlan('approve')} />
              <AgentButton label={t('planReject')} disabled={busy} onClick={() => closePlan('reject')} />
              <AgentButton label={t('planCancel')} variant="danger" disabled={busy} onClick={() => closePlan('cancel')} />
            </div>
          )}

          {plan !== null && plan.items.length === 0 && <Hint text={t('plansEmpty')} />}

          {plan?.items.map((item) =>
            editing === item.id ? (
              <div key={item.id} className="wx-agent-row" style={{ alignItems: 'flex-start' }}>
                <div className="wx-agent-row-main" style={{ gap: 6 }}>
                  <input
                    className="wx-agent-field"
                    value={editContent}
                    onChange={(event) => setEditContent(event.target.value)}
                  />
                  <input
                    className="wx-agent-field"
                    placeholder={t('planItemNote')}
                    value={editNote}
                    onChange={(event) => setEditNote(event.target.value)}
                  />
                </div>
                <AgentButton label={t('save')} variant="primary" disabled={busy} onClick={() => saveEdit(item.id)} />
                <AgentButton label={t('cancel')} onClick={() => setEditing(null)} />
              </div>
            ) : (
              <div key={item.id} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">{item.content}</span>
                  {item.dependsOn.length > 0 && (
                    <span className="wx-agent-row-meta">
                      {t('planItemDependencies')}: {item.dependsOn.join(', ')}
                    </span>
                  )}
                  {item.note !== undefined && item.note.length > 0 && (
                    <span className="wx-agent-row-meta">{item.note}</span>
                  )}
                </div>
                {open ? (
                  <select
                    className="wx-agent-select"
                    value={item.status}
                    disabled={busy}
                    onChange={(event) => changeItemStatus(item.id, event.target.value as PlanItemStatus)}
                  >
                    {ITEM_STATUSES.map((status) => (
                      <option key={status} value={status}>{planItemStatusLabel(t, status)}</option>
                    ))}
                  </select>
                ) : (
                  <StatusChip
                    label={planItemStatusLabel(t, item.status)}
                    color={item.status === 'completed' ? 'var(--wx-success)' : 'var(--wx-label-tertiary)'}
                  />
                )}
                {open && (
                  <IconButton
                    label={t('planItemEdit')}
                    disabled={busy}
                    onClick={() => startEdit(item.id, item.content, item.note)}
                  >
                    ✎
                  </IconButton>
                )}
                {open && (
                  <IconButton
                    label={t('planItemRemove')}
                    disabled={busy}
                    onClick={() => removeItem(item.id)}
                  />
                )}
              </div>
            ),
          )}

          {open && (
            <div className="wx-agent-toolbar">
              <input
                className="wx-agent-search"
                style={{ flex: 1, width: 'auto' }}
                placeholder={t('planItemContentPlaceholder')}
                value={itemContent}
                onChange={(event) => setItemContent(event.target.value)}
              />
              <AgentButton label={t('planAddItem')} disabled={busy} onClick={addItem} />
            </div>
          )}
        </div>
      )}

      <div className="wx-agent-section-head" style={{ marginTop: 6 }}>
        <h3 className="wx-agent-card-title">{t('planHistory')}</h3>
      </div>
      {rows.length === 0 ? (
        <EmptyState text={t('planHistoryEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {rows.map((row) => (
            <div key={row.id} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{row.title}</span>
                {row.summary.length > 0 && <span className="wx-agent-row-meta">{row.summary}</span>}
              </div>
              <StatusChip
                label={planStatusLabel(t, row.status as PlanProjection['proposal']['status'])}
                color={planStatusColor(row.status as PlanProjection['proposal']['status'])}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
