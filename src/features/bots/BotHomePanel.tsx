/**
 * 右栏 bot Home 面板（P1）：Needs you / In progress / Planned / Done。
 *
 * 数据来自 `bot.item.*`；每 5s 轮询一次，操作后立即刷新。
 * 点击 item 打开 `BotItemView` 详情；needs_you 项会拉取提问原文与选项。
 * 样式统一走 `bots.css`（域入口注入一次）。
 */

import React from 'react'
import type { BotItem, BotItemCounts, BotsHost } from './host'
import type { Translate } from './locales'
import { BotItemView } from './BotItemView'
import { ensureBotsCss } from './styles'

export interface BotHomePanelProps {
  botId: string
  botName?: string
  host: BotsHost
  t: Translate
}

const GROUPS: Array<{ key: 'needs' | 'progress' | 'planned' | 'done'; statuses: BotItem['status'][] }> = [
  { key: 'needs', statuses: ['needs_you'] },
  { key: 'progress', statuses: ['working', 'waiting'] },
  { key: 'planned', statuses: ['planned'] },
  { key: 'done', statuses: ['done'] },
]

const GROUP_LABEL: Record<string, string> = {
  needs: 'Needs you',
  progress: 'In progress',
  planned: 'Planned',
  done: 'Done',
}

function timeAgo(time: number): string {
  const diff = Date.now() - time
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

/** 从 item 事件里取最近一次提问的原文（后端把问题存在 status 事件的 data.question）。 */
async function readQuestion(host: BotsHost, item: BotItem): Promise<string> {
  if (item.questionEvent === undefined) return ''
  try {
    const detail = await host.getItem(item.uid)
    const event = detail.events.find((entry) => entry.id === item.questionEvent)
    const question = event?.data?.question
    return typeof question === 'string' ? question : ''
  } catch {
    return ''
  }
}

export function BotHomePanel(props: BotHomePanelProps): React.JSX.Element {
  const { botId, host, t } = props
  const [items, setItems] = React.useState<BotItem[]>([])
  const [counts, setCounts] = React.useState<BotItemCounts>({ needsYou: 0, working: 0, planned: 0, done: 0 })
  const [botName, setBotName] = React.useState<string | undefined>(props.botName)
  const [selected, setSelected] = React.useState<BotItem | null>(null)
  const [questions, setQuestions] = React.useState<Record<string, string>>({})
  const [error, setError] = React.useState<string | null>(null)
  const [title, setTitle] = React.useState('')
  const [creating, setCreating] = React.useState(false)
  const [loaded, setLoaded] = React.useState(false)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  // 轮询竞态：后发结果覆盖先发会让列表回跳。
  const refreshSeq = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const seq = ++refreshSeq.current
    try {
      const [list, nextCounts] = await Promise.all([
        host.listItems(botId),
        host.itemCounts(botId),
      ])
      if (seq !== refreshSeq.current) return
      setItems(list.items)
      setCounts(nextCounts)
      setError(null)
    } catch (reason) {
      if (seq !== refreshSeq.current) return
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (seq === refreshSeq.current) setLoaded(true)
    }
  }, [botId, host])

  React.useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      // 页面隐藏时不打后端，回到前台立即补一次。
      if (document.visibilityState === 'visible') void refresh()
    }, 5_000)
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  React.useEffect(() => {
    let alive = true
    void host
      .get(botId)
      .then((bot) => {
        if (alive) setBotName(bot.name)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [botId, host])

  // 需要你回答的项：按需拉提问原文，避免每次轮询都拉全量事件。
  const needsYouIds = React.useMemo(
    () => items.filter((item) => item.status === 'needs_you').map((item) => item.uid),
    [items],
  )
  React.useEffect(() => {
    let alive = true
    const missing = needsYouIds.filter((uid) => questions[uid] === undefined)
    if (missing.length === 0) return () => { alive = false }
    void Promise.all(
      missing.map(async (uid) => {
        const item = items.find((entry) => entry.uid === uid)
        if (item === undefined) return [uid, ''] as const
        return [uid, await readQuestion(host, item)] as const
      }),
    ).then((rows) => {
      if (!alive) return
      setQuestions((prev) => ({ ...prev, ...Object.fromEntries(rows) }))
    })
    return () => {
      alive = false
    }
  }, [needsYouIds, items, questions, host])

  const create = async (): Promise<void> => {
    if (title.trim().length === 0 || creating) return
    setCreating(true)
    try {
      const chatId = await host.homeChat(botId)
      const item = await host.createItem({ botId, chatId, title: title.trim() })
      setTitle('')
      setSelected(item)
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCreating(false)
    }
  }

  const answer = async (item: BotItem, text: string): Promise<void> => {
    try {
      await host.answerItem(item.uid, text)
      setSelected(null)
      setQuestions((prev) => {
        const next = { ...prev }
        delete next[item.uid]
        return next
      })
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  return (
    <div className="wx-bot-home">
      <div className="wx-bot-home-head">
        <div>
          <h2>{botName ?? props.botName ?? t('title')}</h2>
          <p>
            {counts.needsYou > 0 ? `${counts.needsYou} 项需要你 · ` : ''}
            {counts.working} 进行中 · {counts.planned} 计划 · {counts.done} 完成
          </p>
        </div>
        <button type="button" onClick={() => void refresh()} title="刷新" aria-label="刷新">
          ↻
        </button>
      </div>

      <div className="wx-bot-home-create">
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="给 bot 加一个工作项…"
          aria-label="工作项标题"
          onKeyDown={(event) => {
            if (event.key === 'Enter') void create()
          }}
        />
        <button type="button" onClick={() => void create()} disabled={creating || title.trim().length === 0}>
          添加
        </button>
      </div>

      <div aria-live="polite">
        {error !== null ? <div className="wx-bot-home-error">{error}</div> : null}
      </div>

      {GROUPS.map((group) => {
        const rows = items.filter((item) => group.statuses.includes(item.status))
        if (rows.length === 0) return null
        return (
          <section key={group.key} className="wx-bot-home-group" data-group={group.key}>
            <h3>
              {GROUP_LABEL[group.key]}
              <span>{rows.length}</span>
            </h3>
            {rows.map((item) => (
              <div key={item.uid} className="wx-bot-home-item" data-status={item.status}>
                <button type="button" className="wx-bot-home-item-main" onClick={() => setSelected(item)}>
                  <span className="wx-bot-home-item-no">#{item.number}</span>
                  <span className="wx-bot-home-item-title">{item.title}</span>
                  <span className="wx-bot-home-item-time">{timeAgo(item.lastActivityAt)}</span>
                </button>
                {item.status === 'needs_you' ? (
                  <div className="wx-bot-home-answer">
                    <div className="wx-bot-home-question">{questions[item.uid] || '等待你的回答'}</div>
                    <div className="wx-bot-home-quick">
                      {(item.questionOptions ?? []).map((option) => (
                        <button key={option} type="button" onClick={() => void answer(item, option)}>
                          {option}
                        </button>
                      ))}
                      <button type="button" onClick={() => void answer(item, '继续')}>继续</button>
                      <button type="button" onClick={() => setSelected(item)}>回答…</button>
                    </div>
                  </div>
                ) : null}
                {item.assignee.kind === 'bot' ? <span className="wx-bot-home-assignee">→ {item.assignee.botId}</span> : null}
              </div>
            ))}
          </section>
        )
      })}

      {items.length === 0 ? (
        <div className="wx-bot-home-empty">{loaded ? t('noItems') : '…'}</div>
      ) : null}

      {selected !== null ? (
        <BotItemView
          item={selected}
          botId={botId}
          host={host}
          t={t}
          onClose={() => {
            setSelected(null)
            void refresh()
          }}
          onChanged={(item) => {
            setSelected(item)
            void refresh()
          }}
        />
      ) : null}
    </div>
  )
}
