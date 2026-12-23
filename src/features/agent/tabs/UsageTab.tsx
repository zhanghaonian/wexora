/**
 * 智能体页 · 可观测性 / 评估标签页（P9-01/02/03/04/06/07/10）。
 */
import React from 'react'
import type { AgentHost } from '../host'
import { AgentButton, EmptyState, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'
import { formatDateTime } from './format'

export interface UsageTabProps {
  host: AgentHost
  t: Translate
}

interface UsageSummary {
  totalInputTokens: number
  totalOutputTokens: number
  totalCost: number
  byModel: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; cost: number; calls: number }>
  bySession: Array<{ sessionId: string; cost: number; calls: number }>
}

interface Metrics {
  uptimeSec: number
  heapUsedMb: number
  rssMb: number
  eventLoopLagMs: number
  turns: { total: number; errors: number; errorRate: number; avgDurationMs: number; p95DurationMs: number; totalTokens: number }
  errors: Array<{ type: string; count: number }>
}

function Stat(props: { label: string; value: string }) {
  return (
    <div style={{ padding: '10px 12px', border: '1px solid var(--wx-border-l2)', borderRadius: 10, minWidth: 130 }}>
      <div style={{ fontSize: 11, color: 'var(--wx-label-tertiary)' }}>{props.label}</div>
      <div style={{ fontSize: 18, fontWeight: 600, marginTop: 2 }}>{props.value}</div>
    </div>
  )
}

export function UsageTab(props: UsageTabProps): React.ReactNode {
  const { host, t } = props
  const [usage, setUsage] = React.useState<UsageSummary | undefined>()
  const [metrics, setMetrics] = React.useState<Metrics | undefined>()
  const [audit, setAudit] = React.useState<{ total: number; last24h: number } | undefined>()
  const [crashes, setCrashes] = React.useState<Array<{ id: string; message: string; at: number }>>([])
  const [feedback, setFeedback] = React.useState<{ total: number; up: number; down: number } | undefined>()
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [provider, setProvider] = React.useState('deepseek')
  const [model, setModel] = React.useState('deepseek-chat')
  const [prompt, setPrompt] = React.useState('请用一句话解释什么是混合检索。')
  const [compare, setCompare] = React.useState<Array<{ provider: string; model: string; text: string; durationMs: number; error?: string }>>([])

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const [usageValue, metricsValue, auditValue, crashValue, feedbackValue] = await Promise.all([
        host.usageSummary(),
        host.metricsSnapshot(),
        host.auditSummary(),
        host.crashList(20),
        host.feedbackStats(),
      ])
      setUsage(usageValue)
      setMetrics(metricsValue)
      setAudit(auditValue)
      setCrashes(crashValue)
      setFeedback(feedbackValue)
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const runEval = (): void => {
    if (busy) return
    setBusy(true)
    void host
      .evalRun(provider, model, 20)
      .then((result) => {
        setError(`评估完成：${result.passed}/${result.total} 通过（${Math.round(result.passRate * 100)}%）`)
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const runCompare = (): void => {
    if (busy) return
    setBusy(true)
    void host
      .modelCompareRun(prompt, [
        { provider, model },
        { provider: 'deepseek', model: 'deepseek-chat' },
      ])
      .then((results) => setCompare(results))
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
        <AgentButton label={t('evalRun')} variant="primary" disabled={busy} onClick={runEval} />
        <AgentButton label={t('modelCompare')} disabled={busy} onClick={runCompare} />
      </div>

      <ErrorText text={error} />

      {loading && usage === undefined ? (
        <Hint text={t('loading')} />
      ) : (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
            <Stat label={t('usageInputTokens')} value={String(usage?.totalInputTokens ?? 0)} />
            <Stat label={t('usageOutputTokens')} value={String(usage?.totalOutputTokens ?? 0)} />
            <Stat label={t('usageCost')} value={`$${(usage?.totalCost ?? 0).toFixed(4)}`} />
            <Stat label={t('metricsTurns')} value={String(metrics?.turns.total ?? 0)} />
            <Stat label={t('metricsErrorRate')} value={`${Math.round((metrics?.turns.errorRate ?? 0) * 100)}%`} />
            <Stat label={t('metricsP95')} value={`${metrics?.turns.p95DurationMs ?? 0}ms`} />
            <Stat label={t('metricsHeap')} value={`${metrics?.heapUsedMb ?? 0}MB`} />
            <Stat label={t('auditTotal')} value={String(audit?.total ?? 0)} />
            <Stat label={t('feedbackUp')} value={String(feedback?.up ?? 0)} />
            <Stat label={t('feedbackDown')} value={String(feedback?.down ?? 0)} />
          </div>

          <div className="wx-agent-section-head">
            <input
              className="wx-agent-search"
              placeholder={t('evalPrompt')}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />
            <input
              className="wx-agent-search"
              style={{ width: 120 }}
              value={provider}
              onChange={(event) => setProvider(event.target.value)}
            />
            <input
              className="wx-agent-search"
              style={{ width: 160 }}
              value={model}
              onChange={(event) => setModel(event.target.value)}
            />
          </div>

          <div className="wx-agent-card">
            {(usage?.byModel ?? []).length === 0 ? (
              <EmptyState text={t('usageEmpty')} />
            ) : (
              usage!.byModel.map((row) => (
                <div key={`${row.provider}/${row.model}`} className="wx-agent-row">
                  <div className="wx-agent-row-main">
                    <span className="wx-agent-row-title">
                      {row.provider}/{row.model}
                    </span>
                    <span className="wx-agent-row-meta">
                      {t('usageCalls')}: {row.calls} · {t('usageInputTokens')}: {row.inputTokens} · {t('usageOutputTokens')}: {row.outputTokens}
                    </span>
                  </div>
                  <StatusChip label={`$${row.cost.toFixed(4)}`} color="var(--wx-state-business-primary)" />
                </div>
              ))
            )}
          </div>

          {compare.length > 0 && (
            <div className="wx-agent-card" style={{ marginTop: 12 }}>
              {compare.map((row) => (
                <div key={`${row.provider}/${row.model}`} className="wx-agent-row">
                  <div className="wx-agent-row-main">
                    <span className="wx-agent-row-title">
                      {row.provider}/{row.model}
                    </span>
                    <span className="wx-agent-row-meta">
                      {row.durationMs}ms{row.error === undefined ? '' : ` · ${row.error}`}
                    </span>
                  </div>
                  <span style={{ fontSize: 12, color: 'var(--wx-label-secondary)', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {row.text}
                  </span>
                </div>
              ))}
            </div>
          )}

          {crashes.length > 0 && (
            <div className="wx-agent-card" style={{ marginTop: 12 }}>
              {crashes.map((crash) => (
                <div key={crash.id} className="wx-agent-row">
                  <div className="wx-agent-row-main">
                    <span className="wx-agent-row-title">{crash.message}</span>
                    <span className="wx-agent-row-meta">{formatDateTime(crash.at)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}
