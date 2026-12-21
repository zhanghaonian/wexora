/**
 * 智能体页 · 审批标签页。
 *
 * 工具审批帧（`approval/requested`）由对话里的审批卡负责「允许 / 拒绝」；
 * 这里只读列出当前会话挂起的审批，并提供「撤销」（`approval.cancel`）——
 * 用户关掉请求或会话取消时用得上。
 */

import React from 'react'
import type { AgentHost, PendingApproval } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  type Translate,
} from './shared'

export interface ApprovalsTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
}

function formatTime(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleTimeString()
  } catch {
    return ''
  }
}

export function ApprovalsTab(props: ApprovalsTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [rows, setRows] = React.useState<PendingApproval[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setRows([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      setRows(await host.approvalPending(sessionId))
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

  const cancel = (approvalId: string): void => {
    if (busy || sessionId === undefined) return
    setBusy(true)
    void host
      .approvalCancel({ sessionId, approvalId })
      .then((accepted) => {
        setNotice(accepted ? t('approvalCancelled') : t('approvalCancelFailed'))
        return load()
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  if (sessionId === undefined) {
    return (
      <section className="wx-agent-section">
        <Hint text={t('approvalNoSession')} />
      </section>
    )
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <Hint text={t('approvalHint')} />
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      {rows.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('approvalEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {rows.map((row) => (
            <div key={row.approvalId} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{row.toolName}</span>
                <span className="wx-agent-row-meta">
                  {row.reason !== undefined && row.reason.length > 0
                    ? `${t('approvalReason')}: ${row.reason}`
                    : t('approvalTool')}
                  {row.callId !== undefined ? ` · ${row.callId}` : ''}
                  {` · ${formatTime(row.createdAt)}`}
                </span>
                {row.arguments !== undefined && (
                  <details className="wx-agent-approval-args">
                    <summary>{t('approvalArguments')}</summary>
                    <pre>{JSON.stringify(row.arguments, null, 2)}</pre>
                  </details>
                )}
              </div>
              <StatusChip label={t('planStatusPending')} color="var(--wx-state-business-primary)" />
              <AgentButton label={t('approvalCancel')} variant="danger" disabled={busy} onClick={() => cancel(row.approvalId)} />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
