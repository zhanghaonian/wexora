/**
 * 审计面板（P4）：bot 创建 / 更新 / 自动化 / 连接器 / 成员 / worker 事件。
 */

import React from 'react'
import type { BotsHost, BotAuditEntry } from './host'
import type { Translate } from './locales'
import { Tag } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'
import { formatDateTime } from './visual'

export function BotAuditPanel(props: { botId?: string; host: BotsHost; t: Translate }): React.JSX.Element {
  const { botId, host, t } = props
  const [entries, setEntries] = React.useState<BotAuditEntry[]>([])
  const [error, setError] = React.useState<string | null>(null)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  React.useEffect(() => {
    let alive = true
    void host
      .audit(botId)
      .then((value) => {
        if (alive) setEntries(value)
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      alive = false
    }
  }, [botId, host])

  return (
    <div className="wx-bot-panel">
      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('audit')}</h4>
          <p className="wx-bot-panel-hint">{t('noAuditHint')}</p>
        </div>
        {entries.length === 0 ? (
          <div className="wx-bot-panel-empty">{t('noAudit')}</div>
        ) : (
          <ul className="wx-bot-panel-list">
            {entries.map((entry, index) => (
              <li key={`${entry.time}-${index}`} className="wx-bot-panel-list-row">
                <span className="wx-bot-panel-title-line">
                  <span className="wx-bot-panel-name">{entry.type}</span>
                  {entry.outcome !== undefined ? (
                    <span className="wx-bot-panel-status" data-status={entry.outcome}>
                      <Tag>{entry.outcome}</Tag>
                    </span>
                  ) : null}
                </span>
                <span className="wx-bot-panel-meta">
                  {entry.target ?? entry.actor ?? ''}
                  {' · '}{formatDateTime(entry.time)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
