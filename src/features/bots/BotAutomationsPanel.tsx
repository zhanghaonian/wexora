/**
 * 自动化面板（P2）：定时 / 事件 / webhook 的定义、暂停 / 恢复 / run now / history。
 *
 * 视觉与「插件」页一致：卡片 12px 圆角、1px `--wx-border-l2`、14/22 标题、
 * 12/18 说明；按钮 / 开关 / 标签复用 `@/features/plugins/components`。
 */

import React from 'react'
import type { BotAutomation, BotAutomationKind, BotAutomationRun, BotsHost } from './host'
import type { Translate } from './locales'
import { Button, Switch, Tag } from '@/features/plugins/components'
import { formatDateTime } from './visual'
import { ensureBotsCss } from './styles'

export interface BotAutomationsPanelProps {
  botId: string
  host: BotsHost
  t: Translate
}

type ScheduleKind = 'interval' | 'daily' | 'weekdays' | 'weekly' | 'cron' | 'rrule'

const SCHEDULE_KINDS: ScheduleKind[] = ['interval', 'daily', 'weekdays', 'weekly', 'cron', 'rrule']

export function BotAutomationsPanel(props: BotAutomationsPanelProps): React.JSX.Element {
  const { botId, host, t } = props
  const [rows, setRows] = React.useState<BotAutomation[]>([])
  const [runs, setRuns] = React.useState<Record<string, BotAutomationRun[]>>({})
  const [error, setError] = React.useState<string | null>(null)
  const [name, setName] = React.useState('')
  const [kind, setKind] = React.useState<BotAutomationKind>('schedule')
  const [scheduleKind, setScheduleKind] = React.useState<ScheduleKind>('interval')
  const [scheduleExpr, setScheduleExpr] = React.useState('1h')
  const [eventSource, setEventSource] = React.useState('message')
  const [prompt, setPrompt] = React.useState('')
  const [lookAround, setLookAround] = React.useState(false)
  const [memoryUpkeep, setMemoryUpkeep] = React.useState(false)
  const [enabled, setEnabled] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      setRows(await host.listAutomations(botId))
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [botId, host])

  React.useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 10_000)
    return () => window.clearInterval(timer)
  }, [refresh])

  const canCreate =
    name.trim().length > 0 &&
    prompt.trim().length > 0 &&
    (kind !== 'schedule' || scheduleExpr.trim().length > 0) &&
    (kind !== 'event' || eventSource.trim().length > 0)

  const guard = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : String(reason))
  }

  const create = async (): Promise<void> => {
    if (name.trim().length === 0 || prompt.trim().length === 0) return
    setBusy(true)
    try {
      await host.createAutomation({
        botId,
        name: name.trim(),
        kind,
        ...(kind === 'schedule' ? { schedule: { kind: scheduleKind, expr: scheduleExpr.trim() } } : {}),
        ...(kind === 'event' ? { event: { source: eventSource.trim(), filter: {} } } : {}),
        ...(kind === 'webhook' ? { webhook: {} } : {}),
        prompt: prompt.trim(),
        enabled,
        lookAround,
        memoryUpkeep,
      })
      setName('')
      setPrompt('')
      await refresh()
    } catch (reason) {
      guard(reason)
    } finally {
      setBusy(false)
    }
  }

  const run = async (automation: BotAutomation): Promise<void> => {
    setBusy(true)
    try {
      const result = await host.runAutomation(automation.id)
      // run now 后立即拉一次历史，保证列表里看到的是后端最新状态。
      const next = await host.automationHistory(automation.id).catch(() => [result])
      setRuns((prev) => ({ ...prev, [automation.id]: next.length > 0 ? next : [result] }))
      await refresh()
    } catch (reason) {
      guard(reason)
    } finally {
      setBusy(false)
    }
  }

  const history = async (automation: BotAutomation): Promise<void> => {
    try {
      const next = await host.automationHistory(automation.id)
      setRuns((prev) => ({ ...prev, [automation.id]: next }))
    } catch (reason) {
      guard(reason)
    }
  }

  const toggle = async (automation: BotAutomation): Promise<void> => {
    try {
      if (automation.enabled) await host.pauseAutomation(automation.id)
      else await host.resumeAutomation(automation.id)
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  const remove = async (automation: BotAutomation): Promise<void> => {
    try {
      await host.removeAutomation(automation.id)
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  return (
    <div className="wx-bot-panel">
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('newAutomation')}</h4>
          <p className="wx-bot-panel-hint">{t('noAutomationsHint')}</p>
        </div>
        <div className="wx-bot-panel-form">
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('automationName')}
            aria-label={t('automationName')}
          />
          <select value={kind} onChange={(event) => setKind(event.target.value as BotAutomationKind)} aria-label={t('automationKind')}>
            <option value="schedule">{t('schedule')}</option>
            <option value="event">{t('event')}</option>
            <option value="webhook">{t('webhook')}</option>
          </select>
          {kind === 'schedule' ? (
            <>
              <select
                value={scheduleKind}
                onChange={(event) => setScheduleKind(event.target.value as ScheduleKind)}
                aria-label={t('scheduleKind')}
              >
                {SCHEDULE_KINDS.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
              <input
                value={scheduleExpr}
                onChange={(event) => setScheduleExpr(event.target.value)}
                placeholder="30m / 09:00 / 0 9 * * 1-5"
                aria-label={t('scheduleExpr')}
              />
            </>
          ) : null}
          {kind === 'event' ? (
            <input
              value={eventSource}
              onChange={(event) => setEventSource(event.target.value)}
              placeholder="github / feishu / telegram / message"
              aria-label={t('event')}
            />
          ) : null}
          <input
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={t('prompt')}
            aria-label={t('prompt')}
          />
          <div className="wx-bot-panel-switches">
            <label className="wx-bot-panel-switch">
              <Switch checked={lookAround} onChange={setLookAround} label={t('lookAround')} />
              <span>{t('lookAround')}</span>
            </label>
            <label className="wx-bot-panel-switch">
              <Switch checked={memoryUpkeep} onChange={setMemoryUpkeep} label={t('memoryUpkeep')} />
              <span>{t('memoryUpkeep')}</span>
            </label>
            <label className="wx-bot-panel-switch">
              <Switch checked={enabled} onChange={setEnabled} label={t('createEnabled')} />
              <span>{t('createEnabled')}</span>
            </label>
          </div>
          <div className="wx-bot-panel-form-foot">
            <Button primary disabled={busy || !canCreate} onClick={() => void create()}>
              {t('add')}
            </Button>
          </div>
        </div>
      </section>

      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {rows.length === 0 ? <div className="wx-bot-panel-empty">{t('noAutomations')}</div> : null}

      {rows.map((automation) => (
        <section key={automation.id} className="wx-bot-panel-row">
          <div className="wx-bot-panel-main">
            <div className="wx-bot-panel-title-line">
              <strong className="wx-bot-panel-name">{automation.name}</strong>
              <Tag>{automation.kind}</Tag>
              <Tag beta={automation.enabled}>{automation.enabled ? t('enabled') : t('pausedState')}</Tag>
            </div>
            {automation.schedule !== undefined ? (
              <span className="wx-bot-panel-meta">
                {automation.schedule.kind} · {automation.schedule.expr}
              </span>
            ) : null}
            {automation.webhook?.token !== undefined ? (
              <code className="wx-bot-panel-code">POST /api/bot-hook/{automation.webhook.token}</code>
            ) : null}
            <span className="wx-bot-panel-meta">
              {t('nextRun')}：{formatDateTime(automation.nextRunAt)} · {t('lastRun')}：{formatDateTime(automation.lastRunAt)}
            </span>
            {automation.error !== undefined ? <span className="wx-bot-panel-error">{automation.error}</span> : null}
          </div>
          <div className="wx-bot-panel-actions">
            <Button disabled={busy} onClick={() => void run(automation)}>{t('runNow')}</Button>
            <Button disabled={busy} onClick={() => void toggle(automation)}>
              {automation.enabled ? t('pause') : t('resume')}
            </Button>
            <Button onClick={() => void history(automation)}>{t('history')}</Button>
            <Button onClick={() => void remove(automation)}>{t('remove')}</Button>
          </div>
          {(runs[automation.id] ?? []).length > 0 ? (
            <div className="wx-bot-panel-history-wrap">
              <span className="wx-bot-panel-meta">{t('runHistory')}</span>
              <ul className="wx-bot-panel-history">
                {(runs[automation.id] ?? []).slice(-5).reverse().map((item, index) => (
                  <li key={`${item.id}-${index}`}>
                    <span className="wx-bot-panel-history-status" data-status={item.status}>{item.status}</span>
                    <span>{formatDateTime(item.startedAt)}</span>
                    <span className="wx-bot-panel-history-text">{item.error ?? item.result ?? ''}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ))}
    </div>
  )
}
