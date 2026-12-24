/**
 * 智能体页 · 子智能体标签页。
 *
 * `subagent.list` 列出当前会话派生的子会话（父子关系目录 + 运行态）：
 * 一次性 / 可继续、运行中 / 未运行、是否还有自己的子会话。可继续且运行中的
 * 子会话可以「中断」（`subagent.interrupt`）。
 *
 * P5-3：补上控制面 UI —— 子智能体树（`subagent.descendants`）、用量汇总
 * （`subagent.usage`）、给指定子智能体发消息（`subagent.send`）与向父会话
 * 回报（`subagent.report`）。
 */

import React from 'react'
import type { AgentHost, SubagentListEntry } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  type Translate,
} from './shared'

export interface SubagentsTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
}

type DescendantEntry = Awaited<ReturnType<AgentHost['subagentDescendants']>>['entries'][number]
type UsageSummary = Awaited<ReturnType<AgentHost['subagentUsage']>>

function modeLabel(t: Translate, mode: 'one-shot' | 'continuable'): string {
  return mode === 'continuable' ? t('subagentModeContinuable') : t('subagentModeOneShot')
}

function activityLabel(t: Translate, activity: 'running' | 'inactive'): string {
  return activity === 'running' ? t('subagentActivityRunning') : t('subagentActivityInactive')
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1_000)}s`
}

function formatCost(cost: number): string {
  return `$${cost.toFixed(4)}`
}

export function SubagentsTab(props: SubagentsTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [rows, setRows] = React.useState<SubagentListEntry[]>([])
  const [tree, setTree] = React.useState<DescendantEntry[]>([])
  const [usage, setUsage] = React.useState<UsageSummary | undefined>(undefined)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [target, setTarget] = React.useState('')
  const [message, setMessage] = React.useState('')
  const [report, setReport] = React.useState('')
  const [trace, setTrace] = React.useState<
    | {
        entry: { childSessionId: string; label: string; status: string }
        events: unknown[]
        toolCalls: Array<{ callId: string; name: string; arguments: unknown }>
        tokens: number
        cost: number
        budget: { budgetTokens?: number; budgetCost?: number }
      }
    | undefined
  >(undefined)

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setRows([])
      setTree([])
      setUsage(undefined)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const [list, descendants, usageSummary] = await Promise.all([
        host.subagentList(sessionId),
        host.subagentDescendants(sessionId),
        host.subagentUsage(sessionId),
      ])
      setRows(list)
      setTree(descendants.entries)
      setUsage(usageSummary)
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

  const interrupt = (childSessionId: string): void => {
    if (busy || sessionId === undefined) return
    setBusy(true)
    void host
      .subagentInterrupt({ parentSessionId: sessionId, childSessionId })
      .then(() => {
        setNotice(t('subagentInterrupted'))
        return load()
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const showTrace = (childSessionId: string): void => {
    void host
      .subagentTrace(childSessionId)
      .then((value) => setTrace(value))
      .catch((cause) => setError(messageOf(cause, t)))
  }

  const promote = (childSessionId: string): void => {
    if (busy) return
    setBusy(true)
    void host
      .subagentPromote(childSessionId)
      .then(() => {
        setNotice(t('subagentPromoted'))
        setTrace(undefined)
        return load()
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const send = (): void => {
    if (busy || sessionId === undefined || target.length === 0 || message.trim().length === 0) return
    setBusy(true)
    void host
      .subagentSend({ parentSessionId: sessionId, childSessionId: target, message: message.trim() })
      .then(() => {
        setNotice(t('subagentSent'))
        setMessage('')
        return load()
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const submitReport = (): void => {
    if (busy || target.length === 0 || report.trim().length === 0) return
    setBusy(true)
    void host
      .subagentReport(target, report.trim())
      .then(() => {
        setNotice(t('subagentReported'))
        setReport('')
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  if (sessionId === undefined) {
    return (
      <section className="wx-agent-section">
        <Hint text={t('subagentNoSession')} />
      </section>
    )
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <span />
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      {rows.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('subagentsEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {rows.map((row) => {
            const running = row.kind === 'child' && row.activity === 'running'
            return (
              <div key={row.id} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">
                    {row.kind === 'child' ? (row.label ?? row.id) : row.id}
                  </span>
                  <span className="wx-agent-row-meta">
                    {row.kind === 'child'
                      ? `${modeLabel(t, row.mode)} · ${activityLabel(t, row.activity)}${
                          row.hasChildren ? ` · ${t('subagentHasChildren')}` : ''
                        }`
                      : t('subagentDiagnostic')}
                  </span>
                </div>
                <StatusChip
                  label={row.kind === 'child' ? activityLabel(t, row.activity) : t('subagentDiagnostic')}
                  color={running ? 'var(--wx-success)' : 'var(--wx-label-tertiary)'}
                />
                {row.kind === 'child' && row.activity === 'running' && row.mode === 'continuable' && (
                  <AgentButton
                    label={t('subagentInterrupt')}
                    variant="danger"
                    disabled={busy}
                    onClick={() => interrupt(row.id)}
                  />
                )}
                {row.kind === 'child' && (
                  <>
                    <AgentButton label={t('subagentTrace')} disabled={busy} onClick={() => showTrace(row.id)} />
                    <AgentButton label={t('subagentPromote')} disabled={busy} onClick={() => promote(row.id)} />
                  </>
                )}
              </div>
            )
          })}
        </div>
      )}

      {usage !== undefined && (
        <div className="wx-agent-card" style={{ marginTop: 12 }}>
          <div className="wx-agent-row">
            <div className="wx-agent-row-main">
              <span className="wx-agent-row-title">{t('subagentUsage')}</span>
              <span className="wx-agent-row-meta">
                {`${t('subagentUsageAgents')}: ${usage.totals.agents}`}
                {` · ${t('subagentUsageTokens')}: ${usage.totals.tokens}`}
                {` · ${t('subagentUsageCost')}: ${formatCost(usage.totals.cost)}`}
                {` · ${t('subagentUsageFailed')}: ${usage.totals.failed}`}
                {` · ${t('subagentDuration')}: ${formatDuration(usage.totals.durationMs)}`}
              </span>
            </div>
          </div>
          {usage.agents.map((agent) => (
            <div key={agent.childSessionId} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{agent.label || agent.childSessionId}</span>
                <span className="wx-agent-row-meta">
                  {`${agent.status} · ${t('subagentUsageTokens')}: ${agent.tokens} · ${t('subagentUsageCost')}: ${formatCost(agent.cost)} · ${t('subagentDuration')}: ${formatDuration(agent.durationMs)}`}
                </span>
              </div>
              <StatusChip
                label={t('subagentBudget')}
                color="var(--wx-label-tertiary)"
              />
              <span className="wx-agent-row-meta">
                {agent.budget.budgetTokens === undefined && agent.budget.budgetCost === undefined
                  ? t('subagentBudgetUnlimited')
                  : `${t('subagentUsageTokens')}: ${agent.budget.budgetTokens ?? '∞'} · ${t('subagentUsageCost')}: ${
                      agent.budget.budgetCost === undefined ? '∞' : formatCost(agent.budget.budgetCost)
                    }`}
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="wx-agent-section-head" style={{ marginTop: 12 }}>
        <Hint text={t('subagentTree')} />
      </div>
      <div className="wx-agent-card">
        {tree.length === 0 ? (
          <Hint text={t('subagentTreeEmpty')} />
        ) : (
          tree.map((entry) => (
            <div key={entry.childSessionId} className="wx-agent-row" style={{ paddingLeft: (entry.depth - 1) * 14 }}>
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{entry.label || entry.childSessionId}</span>
                <span className="wx-agent-row-meta">
                  {`${modeLabel(t, entry.mode)} · ${entry.status}`}
                  {entry.hasChildren ? ` · ${t('subagentHasChildren')}` : ''}
                </span>
              </div>
              <AgentButton
                label={target === entry.childSessionId ? t('subagentSelected') : t('subagentSelect')}
                disabled={busy}
                onClick={() => setTarget(entry.childSessionId)}
              />
            </div>
          ))
        )}
      </div>

      {target.length > 0 && (
        <div className="wx-agent-card" style={{ marginTop: 12 }}>
          <div className="wx-agent-row">
            <div className="wx-agent-row-main">
              <span className="wx-agent-row-title">{t('subagentSelected')}</span>
              <span className="wx-agent-row-meta">{target}</span>
            </div>
            <AgentButton label={t('close')} onClick={() => setTarget('')} />
          </div>
          <textarea
            className="wx-agent-field wx-agent-textarea"
            placeholder={t('subagentMessagePlaceholder')}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          <div className="wx-agent-toolbar">
            <AgentButton label={t('subagentSend')} disabled={busy || message.trim().length === 0} onClick={send} />
          </div>
          <textarea
            className="wx-agent-field wx-agent-textarea"
            placeholder={t('subagentReportPlaceholder')}
            value={report}
            onChange={(event) => setReport(event.target.value)}
          />
          <div className="wx-agent-toolbar">
            <AgentButton
              label={t('subagentReport')}
              disabled={busy || report.trim().length === 0}
              onClick={submitReport}
            />
          </div>
        </div>
      )}

      {trace !== undefined && (
        <div className="wx-agent-card" style={{ marginTop: 12 }}>
          <div className="wx-agent-row">
            <div className="wx-agent-row-main">
              <span className="wx-agent-row-title">{trace.entry.label || trace.entry.childSessionId}</span>
              <span className="wx-agent-row-meta">
                {trace.entry.status}
                {` · ${t('subagentTokens')}: ${trace.tokens}`}
                {` · ${t('subagentUsageCost')}: ${formatCost(trace.cost)}`}
                {` · ${t('subagentToolCalls')}: ${trace.toolCalls.length}`}
              </span>
            </div>
            <AgentButton label={t('close')} onClick={() => setTrace(undefined)} />
          </div>
          {trace.toolCalls.length > 0 && (
            <details className="wx-agent-approval-args">
              <summary>{t('subagentToolCalls')}</summary>
              <pre>{JSON.stringify(trace.toolCalls, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </section>
  )
}