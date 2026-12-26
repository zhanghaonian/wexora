/**
 * 智能体页 · 可观测性 / 评估标签页（P9-01/02/03/04/06/07/10）。
 */
import React from 'react'
import type { AgentHost, ModelCompareRow } from '../host'
import { useT } from '../../i18n-bridge'
import { AGENT_NS } from '../locales'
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
  const tUi = useT(AGENT_NS)
  const { host, t } = props
  const [usage, setUsage] = React.useState<UsageSummary | undefined>()
  const [metrics, setMetrics] = React.useState<Metrics | undefined>()
  const [audit, setAudit] = React.useState<{ total: number; last24h: number } | undefined>()
  const [crashes, setCrashes] = React.useState<Array<{ id: string; message: string; at: number }>>([])
  const [feedback, setFeedback] = React.useState<{ total: number; up: number; down: number } | undefined>()
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [catalog, setCatalog] = React.useState<Array<{ provider: string; model: string; label?: string }>>([])
  const [provider, setProvider] = React.useState('')
  const [model, setModel] = React.useState('')
  const [peerKey, setPeerKey] = React.useState('')
  const [prompt, setPrompt] = React.useState('请用一句话解释什么是混合检索。')
  const [compare, setCompare] = React.useState<ModelCompareRow[]>([])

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

  React.useEffect(() => {
    let cancelled = false
    void host.llmModels().then((list) => {
      if (cancelled) return
      setCatalog(list)
      if (list.length > 0) {
        setProvider((prev) => (prev.length > 0 ? prev : list[0]!.provider))
        setModel((prev) => (prev.length > 0 ? prev : list[0]!.model))
        const peer = list.length > 1 ? list[1]! : list[0]!
        setPeerKey((prev) => (prev.length > 0 ? prev : `${peer.provider}/${peer.model}`))
      }
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [host])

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
    const slash = peerKey.indexOf('/')
    const peer = slash > 0 ? { provider: peerKey.slice(0, slash), model: peerKey.slice(slash + 1) } : { provider, model }
    void host
      .modelCompareRun(prompt, [{ provider, model }, peer], { repeats: 3 })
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
            <select
              className="wx-agent-select"
              aria-label={t('modelCompare')}
              value={provider && model ? `${provider}/${model}` : ''}
              onChange={(event) => {
                const idx = event.target.value.indexOf('/')
                if (idx <= 0) return
                setProvider(event.target.value.slice(0, idx))
                setModel(event.target.value.slice(idx + 1))
              }}
            >
              {provider.length > 0 && model.length > 0 && !catalog.some((c) => c.provider === provider && c.model === model) && (
                <option value={`${provider}/${model}`}>{`${provider}/${model}`}</option>
              )}
              {catalog.map((c) => (
                <option key={`${c.provider}/${c.model}`} value={`${c.provider}/${c.model}`}>{`${c.provider}/${c.label ?? c.model}`}</option>
              ))}
            </select>
            <select
              className="wx-agent-select"
              aria-label={`${t('modelCompare')} #2`}
              value={peerKey}
              onChange={(event) => setPeerKey(event.target.value)}
            >
              {catalog.map((c) => (
                <option key={`${c.provider}/${c.model}`} value={`${c.provider}/${c.model}`}>{`${c.provider}/${c.label ?? c.model}`}</option>
              ))}
            </select>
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
            <div className="wx-agent-card" style={{ marginTop: 12, overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'left' }}>{tUi('compareColModel')}</th>
                    <th style={{ textAlign: 'right' }}>{tUi('compareColTokens')}</th>
                    <th style={{ textAlign: 'right' }}>{tUi('compareColCost')}</th>
                    <th style={{ textAlign: 'right' }}>{tUi('compareColScore')}</th>
                    <th style={{ textAlign: 'right' }}>{tUi('compareColDuration')}</th>
                    <th style={{ textAlign: 'right' }}>{tUi('compareColTtft')}</th>
                  </tr>
                </thead>
                <tbody>
                  {[...compare]
                    .sort((a, b) => (a.costPerPoint ?? Number.POSITIVE_INFINITY) - (b.costPerPoint ?? Number.POSITIVE_INFINITY))
                    .map((row) => (
                      <tr key={`${row.provider}/${row.model}`} title={row.error ?? row.text}>
                        <td>{row.provider}/{row.model}</td>
                        <td style={{ textAlign: 'right' }}>{row.tokens ?? row.usage?.totalTokens ?? '-'}</td>
                        <td style={{ textAlign: 'right' }}>{row.cost !== undefined ? `$${row.cost.toFixed(5)}` : '-'}</td>
                        <td style={{ textAlign: 'right' }}>{row.scoreMean !== undefined ? row.scoreMean.toFixed(2) : '-'}</td>
                        <td style={{ textAlign: 'right' }}>{row.durationMs}ms</td>
                        <td style={{ textAlign: 'right' }}>{row.ttftMs !== undefined ? `${row.ttftMs}ms` : '-'}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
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
