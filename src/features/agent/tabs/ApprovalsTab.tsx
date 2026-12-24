/**
 * 智能体页 · 审批标签页。
 *
 * 工具审批帧（`approval/requested`）由对话里的审批卡负责「允许 / 拒绝」；
 * 这里只读列出当前会话挂起的审批，并提供「撤销」（`approval.cancel`）——
 * 用户关掉请求或会话取消时用得上。
 */

import React from 'react'
import type { AgentHost, PendingApproval } from '../host'
import { notifyIfBackground } from '@/features/chat/notify'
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

export interface ApprovalsTabProps {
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

export function ApprovalsTab(props: ApprovalsTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [rows, setRows] = React.useState<PendingApproval[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  /** 已通知过的审批 id：避免每次轮询都弹一次。 */
  const notified = React.useRef<Set<string>>(new Set())

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setRows([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const pending = await host.approvalPending(sessionId)
      setRows(pending)
      // P3-8：新出现的审批在窗口不在前台时发系统通知。
      for (const row of pending) {
        if (notified.current.has(row.approvalId)) continue
        notified.current.add(row.approvalId)
        void notifyIfBackground({
          title: '等待审批',
          body: `${row.toolName}${row.reason === undefined ? '' : `：${row.reason}`}`,
        })
      }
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

  /**
   * P3-41：从这次调用推导一条 allow 规则并落库。之后同一工具 / 同类参数
   * 不再询问；当前这次仍需在对话卡上批准。
   */
  const alwaysAllow = (row: PendingApproval): void => {
    if (busy) return
    setBusy(true)
    void (async () => {
      try {
        const suggestion = await host.permissionSuggestRule({
          tool: row.toolName,
          ...(row.arguments === undefined ? {} : { args: row.arguments }),
          effect: 'allow',
        })
        if (suggestion === null) {
          setNotice(t('approvalAlwaysAllowFailed'))
          return
        }
        await host.permissionSetRule({
          tool: suggestion.tool,
          effect: suggestion.effect,
          pattern: suggestion.pattern,
          ...(suggestion.field === undefined ? {} : { field: suggestion.field }),
          ...(suggestion.reason === undefined ? {} : { reason: suggestion.reason }),
        })
        setNotice(t('approvalAlwaysAllowDone'))
        return await load()
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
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
                {/* P0-2：影响面。用户点「允许」前应该看到改了什么，而不是只有工具名。 */}
                {row.target !== undefined && row.target.length > 0 && (
                  <span className="wx-agent-row-meta">{t('approvalTarget')}: {row.target}</span>
                )}
                {row.effects !== undefined && row.effects.length > 0 && (
                  <span className="wx-agent-row-meta">
                    {t('approvalEffects')}: {row.effects.join(', ')}
                  </span>
                )}
                {row.risk !== undefined && (
                  <span className="wx-agent-row-meta">
                    {t('approvalRisk')}: {row.risk.risk} — {row.risk.reason}
                  </span>
                )}
                {row.diff !== undefined && row.diff.length > 0 && (
                  <details className="wx-agent-approval-diff" open>
                    <summary>{t('approvalDiff')}</summary>
                    <pre>{row.diff}</pre>
                  </details>
                )}
              </div>
              <StatusChip label={t('planStatusPending')} color="var(--wx-state-business-primary)" />
              <AgentButton label={t('approvalAlwaysAllow')} disabled={busy} onClick={() => alwaysAllow(row)} />
              <AgentButton label={t('approvalCancel')} variant="danger" disabled={busy} onClick={() => cancel(row.approvalId)} />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
