/**
 * 用量面板（P4）：按 bot 聚合 token / 成本 / 调用次数。
 */

import { useT } from '../i18n-bridge'
import { BOTS_NS , Translate } from './locales'
import React from 'react'
import type { BotsHost, BotUsage } from './host'
import { ensureBotsCss } from './styles'
import { formatNumber } from './visual'

export function BotUsagePanel(props: { botId: string; host: BotsHost; t: Translate }): React.JSX.Element {
  const tUi = useT(BOTS_NS);
  const { botId, host, t } = props
  const [usage, setUsage] = React.useState<BotUsage | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  React.useEffect(() => {
    let alive = true
    void host
      .usage(botId)
      .then((value) => {
        if (alive) setUsage(value)
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      })
    return () => {
      alive = false
    }
  }, [botId, host])

  const stats: Array<{ label: string; value: string }> = usage === null
    ? []
    : [
        { label: t('usageCalls'), value: formatNumber(usage.calls) },
        { label: t('usageTokens'), value: formatNumber(usage.inputTokens + usage.outputTokens) },
        { label: t('usageCost'), value: `$${usage.cost.toFixed(4)}` },
        { label: t('usageSessions'), value: formatNumber(usage.sessions) },
      ]

  return (
    <div className="wx-bot-panel">
      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {usage === null ? (
        <div className="wx-bot-panel-empty">…</div>
      ) : (
        <>
          <div className="wx-bot-panel-stats">
            {stats.map((stat) => (
              <div key={stat.label} className="wx-bot-panel-stat">
                <span className="wx-bot-panel-stat-value">{stat.value}</span>
                <span className="wx-bot-panel-stat-label">{stat.label}</span>
              </div>
            ))}
          </div>
          <section className="wx-bot-panel-card">
            <div className="wx-bot-panel-head">
              <h4 className="wx-bot-panel-title">{t('usageByModel')}</h4>
            </div>
            {usage.byModel.length === 0 ? (
              <div className="wx-bot-panel-empty">{t('noUsage')}</div>
            ) : (
              <ul className="wx-bot-panel-list">
                {usage.byModel.map((model) => (
                  <li key={`${model.provider}/${model.model}`} className="wx-bot-panel-list-row">
                    <span className="wx-bot-panel-name">{model.provider}/{model.model}</span>
                    <span className="wx-bot-panel-meta">
                      {model.calls} {tUi('runs')}{' '}{formatNumber(model.inputTokens + model.outputTokens)} tokens · ${model.cost.toFixed(4)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  )
}
