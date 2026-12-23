/**
 * 智能体页 · 审计标签页（P0-15）。
 *
 * 只读展示 `audit.list` 的安全相关动作（审批 / 权限 / 凭据 / 插件 / MCP /
 * 备份），支持按类型过滤、刷新、导出 JSONL。审计日志本身在
 * `<dataDir>/audit.jsonl`，这里只是查看器。
 */

import React from 'react'
import type { AgentHost, AuditEntry } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  type Translate,
} from './shared'
import { formatDateTime } from './format'

export interface AuditTabProps {
  host: AgentHost
  t: Translate
}

const FILTERS = [
  '',
  'approval.',
  'permission.',
  'access-mode.',
  'credential.',
  'plugin.',
  'mcp.',
  'backup.',
] as const

function formatTime(timestamp: number): string {
  try {
    return formatDateTime(timestamp)
  } catch {
    return ''
  }
}

function outcomeColor(outcome: string | undefined): string {
  if (outcome === 'rejected' || outcome === 'failed' || outcome === 'denied') return 'var(--wx-error)'
  if (outcome === 'asked' || outcome === 'pending') return 'var(--wx-state-business-primary)'
  return 'var(--wx-success)'
}

export function AuditTab(props: AuditTabProps): React.ReactNode {
  const { host, t } = props
  const [entries, setEntries] = React.useState<AuditEntry[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [filter, setFilter] = React.useState<string>('')
  const [limit, setLimit] = React.useState(200)

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      setEntries(await host.auditList(limit, filter.length === 0 ? undefined : filter))
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [filter, host, limit, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const exportJsonl = (): void => {
    void host
      .auditExport()
      .then((text) => {
        const blob = new Blob([text], { type: 'application/x-ndjson;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = `wexora-audit-${new Date().toISOString().slice(0, 10)}.jsonl`
        link.click()
        URL.revokeObjectURL(url)
      })
      .catch((cause) => setError(messageOf(cause, t)))
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <select
          className="wx-agent-select"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        >
          {FILTERS.map((item) => (
            <option key={item} value={item}>
              {item.length === 0 ? t('auditAll') : `${item}*`}
            </option>
          ))}
        </select>
        <select
          className="wx-agent-select"
          value={String(limit)}
          onChange={(event) => setLimit(Number(event.target.value))}
        >
          <option value="100">100</option>
          <option value="200">200</option>
          <option value="500">500</option>
          <option value="1000">1000</option>
        </select>
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
        <AgentButton label={t('auditExport')} disabled={loading} onClick={exportJsonl} />
      </div>

      <ErrorText text={error} />

      {entries.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('auditEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {entries.map((entry, index) => (
            <div key={`${entry.time}-${index}`} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">
                  {entry.type}
                  {entry.target !== undefined ? ` · ${entry.target}` : ''}
                </span>
                <span className="wx-agent-row-meta">
                  {formatTime(entry.time)}
                  {entry.actor !== undefined ? ` · ${entry.actor}` : ''}
                  {entry.sessionId !== undefined ? ` · ${entry.sessionId}` : ''}
                </span>
                {entry.data !== undefined && (
                  <details className="wx-agent-approval-args">
                    <summary>{t('auditDetails')}</summary>
                    <pre>{JSON.stringify(entry.data, null, 2)}</pre>
                  </details>
                )}
              </div>
              {entry.outcome !== undefined && (
                <StatusChip label={entry.outcome} color={outcomeColor(entry.outcome)} />
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
