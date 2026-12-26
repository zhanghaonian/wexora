/**
 * worker 面板（P3）：派 worker、打开 worker 会话、停止 / 继续。
 */

import React from 'react'
import type { BotsHost, BotWorker } from './host'
import type { Translate } from './locales'
import { Button, Switch, Tag } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'
import { formatDateTime } from './visual'
import { usePoll } from '@/features/shared/use-poll'
import { sharedPollHub } from '@/features/shared/poll-hub'

export interface BotWorkersPanelProps {
  botId: string
  host: BotsHost
  t: Translate
  openSession: (sessionId: string) => void
}

export function BotWorkersPanel(props: BotWorkersPanelProps): React.JSX.Element {
  const { botId, host, t, openSession } = props
  const [rows, setRows] = React.useState<BotWorker[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [prompt, setPrompt] = React.useState('')
  const [itemUid, setItemUid] = React.useState('')
  const [worktree, setWorktree] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const workersKey = `bot-workers:${botId}`
  const loadWorkers = React.useCallback(() => host.listWorkers(botId), [botId, host])
  const refresh = React.useCallback(async () => {
    try {
      sharedPollHub.publish(workersKey, await loadWorkers())
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [workersKey, loadWorkers])
  const workersPoll = usePoll(workersKey, loadWorkers, 5_000)
  React.useEffect(() => {
    if (workersPoll.revision === 0) return
    if (workersPoll.data !== undefined) {
      setRows(workersPoll.data)
      setError(null)
    } else if (workersPoll.error !== undefined) {
      setError(workersPoll.error instanceof Error ? workersPoll.error.message : String(workersPoll.error))
    }
  }, [workersPoll.revision, workersPoll.data, workersPoll.error])

  const guard = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : String(reason))
  }

  const start = async (): Promise<void> => {
    if (prompt.trim().length === 0) return
    setBusy(true)
    try {
      await host.startWorker({
        botId,
        prompt: prompt.trim(),
        ...(itemUid.trim().length > 0 ? { itemUid: itemUid.trim() } : {}),
        worktree,
      })
      setPrompt('')
      setItemUid('')
      await refresh()
    } catch (reason) {
      guard(reason)
    } finally {
      setBusy(false)
    }
  }

  const stop = async (worker: BotWorker): Promise<void> => {
    try {
      await host.stopWorker(worker.id)
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  const resume = async (worker: BotWorker): Promise<void> => {
    try {
      await host.resumeWorker(worker.id)
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  return (
    <div className="wx-bot-panel">
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('workers')}</h4>
          <p className="wx-bot-panel-hint">{t('noWorkersHint')}</p>
        </div>
        <div className="wx-bot-panel-form">
          <input value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={t('workerPrompt')} aria-label={t('workerPrompt')} />
          <input value={itemUid} onChange={(event) => setItemUid(event.target.value)} placeholder={t('workerItem')} aria-label={t('workerItem')} />
          <label className="wx-bot-panel-switch">
            <Switch checked={worktree} onChange={setWorktree} label={t('workerWorktree')} />
            <span>{t('workerWorktree')}</span>
          </label>
          <div className="wx-bot-panel-form-foot">
            <Button primary disabled={busy || prompt.trim().length === 0} onClick={() => void start()}>
              {t('add')}
            </Button>
          </div>
        </div>
      </section>

      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {rows.length === 0 ? <div className="wx-bot-panel-empty">{t('noWorkers')}</div> : null}

      {rows.map((worker) => (
        <section key={worker.id} className="wx-bot-panel-row">
          <div className="wx-bot-panel-main">
            <div className="wx-bot-panel-title-line">
              <strong className="wx-bot-panel-name">{worker.title ?? worker.id}</strong>
              <span className="wx-bot-panel-status" data-status={worker.status}>
                <Tag>{worker.status}</Tag>
              </span>
            </div>
            <span className="wx-bot-panel-meta">
              {worker.isolated
                ? `${worker.branch ?? worker.worktree ?? ''}`
                : t('sharedDir')}
              {' · '}{formatDateTime(worker.startedAt)}
            </span>
            {worker.report !== undefined ? (
              <span className="wx-bot-panel-meta">{worker.report.slice(0, 300)}</span>
            ) : null}
            {worker.error !== undefined ? <span className="wx-bot-panel-error">{worker.error}</span> : null}
          </div>
          <div className="wx-bot-panel-actions">
            <Button onClick={() => openSession(worker.sessionId)}>{t('open')}</Button>
            {worker.status === 'running' ? (
              <Button onClick={() => void stop(worker)}>{t('stop')}</Button>
            ) : (
              <Button onClick={() => void resume(worker)}>{t('continue')}</Button>
            )}
          </div>
        </section>
      ))}
    </div>
  )
}
