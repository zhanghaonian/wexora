/**
 * 智能体页 · 子智能体标签页。
 *
 * `subagent.list` 列出当前会话派生的子会话（父子关系目录 + 运行态）：
 * 一次性 / 可继续、运行中 / 未运行、是否还有自己的子会话。可继续且运行中的
 * 子会话可以「中断」（`subagent.interrupt`）。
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

function modeLabel(t: Translate, mode: 'one-shot' | 'continuable'): string {
  return mode === 'continuable' ? t('subagentModeContinuable') : t('subagentModeOneShot')
}

function activityLabel(t: Translate, activity: 'running' | 'inactive'): string {
  return activity === 'running' ? t('subagentActivityRunning') : t('subagentActivityInactive')
}

export function SubagentsTab(props: SubagentsTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [rows, setRows] = React.useState<SubagentListEntry[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [trace, setTrace] = React.useState<
    | {
        entry: { childSessionId: string; label: string; status: string }
        events: unknown[]
        toolCalls: Array<{ callId: string; name: string; arguments: unknown }>
        tokens: number
      }
    | undefined
  >(undefined)

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setRows([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      setRows(await host.subagentList(sessionId))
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

      {trace !== undefined && (
        <div className="wx-agent-card" style={{ marginTop: 12 }}>
          <div className="wx-agent-row">
            <div className="wx-agent-row-main">
              <span className="wx-agent-row-title">{trace.entry.label || trace.entry.childSessionId}</span>
              <span className="wx-agent-row-meta">
                {trace.entry.status}
                {` · ${t('subagentTokens')}: ${trace.tokens}`}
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
