/**
 * 智能体页 · Trace 时间线（P9-03）。
 */
import React from 'react'
import type { AgentHost } from '../host'
import { AgentButton, EmptyState, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'
import { formatDateTime } from './format'

export interface TraceTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
}

function formatTime(timestamp: number): string {
  try {
    return formatDateTime(timestamp)
  } catch {
    return ''
  }
}

export function TraceTab(props: TraceTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [events, setEvents] = React.useState<Array<{ seq: number; time: number; type: string; data: unknown }>>([])
  const [truncated, setTruncated] = React.useState(false)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setEvents([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const trace = await host.sessionTrace(sessionId, 500)
      setEvents(trace.events)
      setTruncated(trace.truncated)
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
        <Hint text={truncated ? t('traceTruncated') : t('traceHint')} />
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
      </div>
      <ErrorText text={error} />
      {events.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('traceEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {events.map((event) => (
            <div key={event.seq} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">
                  #{event.seq} {event.type}
                </span>
                <span className="wx-agent-row-meta">{formatTime(event.time)}</span>
                <details className="wx-agent-approval-args">
                  <summary>{t('traceData')}</summary>
                  <pre>{JSON.stringify(event.data, null, 2)}</pre>
                </details>
              </div>
              <StatusChip label={event.type.split('/')[0] ?? event.type} color="var(--wx-label-tertiary)" />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
