/**
 * 工作项详情（P1）：状态 / 评论 / 事件 / 链接 / 改派 / Needs you 回答。
 */

import { translate , useT } from '../i18n-bridge'
import { BOTS_NS , Translate } from './locales'
import React from 'react'
import type { BotItem, BotItemEvent, BotItemLink, BotItemStatus, BotsHost } from './host'
import { ensureBotsCss } from './styles'

export interface BotItemViewProps {
  item: BotItem
  botId: string
  host: BotsHost
  t: Translate
  onClose: () => void
  onChanged: (item: BotItem) => void
}

const STATUSES: BotItemStatus[] = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']
const LINK_KINDS: Array<'dispatch' | 'pr' | 'url' | 'file' | 'automation'> = ['dispatch', 'pr', 'url', 'file', 'automation']

const STATUS_LABEL: Record<BotItemStatus, string> = {
  planned: 'planned',
  working: 'inProgress',
  waiting: 'waitingOnExternal',
  needs_you: 'needsYou2',
  done: 'done',
  canceled: 'canceled',
}

const LINK_LABEL: Record<BotItemLink['kind'], string> = {
  dispatch: 'worker',
  pr: 'PR',
  url: 'link',
  file: 'file',
  automation: 'automations',
}

/**
 * 只允许安全协议：`javascript:` / `data:` 这类会被当成可执行 URL，
 * 用户输入的链接必须挡掉（XSS）。相对路径与 http(s)/file 放行。
 */
function safeHref(ref: string): string | undefined {
  const value = ref.trim()
  if (value.length === 0) return undefined
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return /^(https?|file):/i.test(value) ? value : undefined
  }
  return value
}

function statusText(value: unknown): string {
  const key = String(value ?? '')
  return STATUS_LABEL[key as BotItemStatus] ? translate(BOTS_NS, STATUS_LABEL[key as BotItemStatus]) : key
}

function eventLabel(event: BotItemEvent): string {
  const data = event.data
  if (event.kind === 'status') return `${statusText(data.from)} → ${statusText(data.to)}`
  if (event.kind === 'commented') return String(data.text ?? '')
  if (event.kind === 'linked') return `${LINK_LABEL[data.kind as BotItemLink['kind']] ? translate(BOTS_NS, LINK_LABEL[data.kind as BotItemLink['kind']]) : String(data.kind ?? '')}: ${String(data.ref ?? '')}`
  if (event.kind === 'reassigned') return `→ ${typeof data.to === 'object' && data.to !== null ? JSON.stringify(data.to) : String(data.to ?? '')}`
  if (event.kind === 'snoozed') return `until ${String(data.until ?? '')}`
  return event.kind
}

export function BotItemView(props: BotItemViewProps): React.JSX.Element {
  const tUi = useT(BOTS_NS);
  const { item, host, t } = props
  const [title, setTitle] = React.useState(item.title)
  const [description, setDescription] = React.useState(item.description ?? '')
  const [comment, setComment] = React.useState('')
  const [question, setQuestion] = React.useState('')
  const [linkKind, setLinkKind] = React.useState<(typeof LINK_KINDS)[number]>('url')
  const [linkRef, setLinkRef] = React.useState('')
  const [assignee, setAssignee] = React.useState(item.assignee.kind === 'owner' ? 'owner' : item.assignee.botId)
  const [events, setEvents] = React.useState<BotItemEvent[]>([])
  const [links, setLinks] = React.useState<BotItemLink[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  // Esc 关闭：与 Modal 的行为一致。
  const { onClose } = props
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const reload = React.useCallback(async () => {
    try {
      const detail = await host.getItem(item.uid)
      setEvents(detail.events)
      setLinks(detail.links)
      setTitle(detail.item.title)
      setDescription(detail.item.description ?? '')
      setAssignee(detail.item.assignee.kind === 'owner' ? 'owner' : detail.item.assignee.botId)
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [host, item.uid])

  React.useEffect(() => {
    void reload()
  }, [reload])

  const run = async (action: () => Promise<BotItem>): Promise<void> => {
    setBusy(true)
    try {
      const next = await action()
      props.onChanged(next)
      await reload()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wx-bot-item-view" role="dialog" aria-modal="true" aria-label={translate(BOTS_NS, 'workItemP0', { p0: (item.number) })}>
      <div className="wx-bot-item-head">
        <div>
          <span className="wx-bot-item-no">#{item.number}</span>
          <span className="wx-bot-item-status" data-status={item.status}>{tUi(STATUS_LABEL[item.status])}</span>
        </div>
        <button type="button" onClick={props.onClose} aria-label="关闭">×</button>
      </div>

      <input className="wx-bot-item-title" value={title} onChange={(event) => setTitle(event.target.value)} />
      <textarea
        className="wx-bot-item-desc"
        value={description}
        rows={4}
        placeholder={t('itemDescription')}
        onChange={(event) => setDescription(event.target.value)}
      />
      <div className="wx-bot-item-actions">
        <button type="button" disabled={busy} onClick={() => void run(() => host.updateItem(item.uid, { title, description }))}>
          {t('save')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void (async () => {
              setBusy(true)
              try {
                await host.removeItem(item.uid)
                props.onClose()
              } catch (reason) {
                setError(reason instanceof Error ? reason.message : String(reason))
              } finally {
                setBusy(false)
              }
            })()
          }
        >
          {t('delete')}
        </button>
      </div>

      <div className="wx-bot-item-statuses">
        {STATUSES.map((status) => (
          <button
            key={status}
            type="button"
            data-active={item.status === status ? '1' : '0'}
            aria-pressed={item.status === status}
            disabled={busy}
            onClick={() => void run(() => host.setItemStatus(item.uid, status))}
          >
            {tUi(STATUS_LABEL[status])}
          </button>
        ))}
      </div>

      {item.status === 'needs_you' ? (
        <div className="wx-bot-item-ask">
          <div className="wx-bot-item-label">{t('needsYou')}</div>
          <div className="wx-bot-item-inline">
            <input value={question} onChange={(event) => setQuestion(event.target.value)} placeholder={t('answerPlaceholder')} />
            <button
              type="button"
              disabled={busy || question.trim().length === 0}
              onClick={() => void run(() => host.answerItem(item.uid, question.trim()))}
            >
              {t('answer')}
            </button>
          </div>
          {(item.questionOptions ?? []).length > 0 ? (
            <div className="wx-bot-item-options">
              {(item.questionOptions ?? []).map((option) => (
                <button key={option} type="button" disabled={busy} onClick={() => void run(() => host.answerItem(item.uid, option, option))}>
                  {option}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="wx-bot-item-section">
        <div className="wx-bot-item-label">{t('comment')}</div>
        <textarea value={comment} rows={3} onChange={(event) => setComment(event.target.value)} />
        <button
          type="button"
          disabled={busy || comment.trim().length === 0}
          onClick={() =>
            void run(async () => {
              const next = await host.commentItem(item.uid, comment.trim())
              setComment('')
              return next
            })
          }
        >
          {t('comment')}
        </button>
      </div>

      <div className="wx-bot-item-section">
        <div className="wx-bot-item-label">{t('link')}</div>
        <div className="wx-bot-item-inline">
          <select value={linkKind} onChange={(event) => setLinkKind(event.target.value as (typeof LINK_KINDS)[number])}>
            {LINK_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
          </select>
          <input value={linkRef} onChange={(event) => setLinkRef(event.target.value)} placeholder="https://…" />
          <button
            type="button"
            disabled={busy || linkRef.trim().length === 0}
            onClick={() =>
              void run(async () => {
                const next = await host.linkItem(item.uid, linkKind, linkRef.trim())
                setLinkRef('')
                return next
              })
            }
          >
            {t('add')}
          </button>
        </div>
        {links.length > 0 ? (
          <ul className="wx-bot-item-links">
            {links.map((link) => {
              const href = safeHref(link.ref)
              return (
                <li key={`${link.addedEvent}-${link.ref}`}>
                  {href === undefined ? (
                    <span>{tUi(LINK_LABEL[link.kind])} · {link.ref}</span>
                  ) : (
                    <a href={href} target="_blank" rel="noreferrer noopener">
                      {tUi(LINK_LABEL[link.kind])} · {link.ref}
                    </a>
                  )}
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>

      <div className="wx-bot-item-section">
        <div className="wx-bot-item-label">{t('assign')}</div>
        <div className="wx-bot-item-inline">
          <input value={assignee} onChange={(event) => setAssignee(event.target.value)} placeholder={translate(BOTS_NS, 'ownerOrBotId')} />
          <button
            type="button"
            disabled={busy || assignee.trim().length === 0}
            onClick={() =>
              void run(() =>
                host.assignItem(
                  item.uid,
                  assignee.trim() === 'owner' ? { kind: 'owner' } : { kind: 'bot', botId: assignee.trim() },
                ),
              )
            }
          >
            {t('assign')}
          </button>
        </div>
      </div>

      <div className="wx-bot-item-section">
        <div className="wx-bot-item-label">{t('events')}</div>
        <ul className="wx-bot-item-events">
          {[...events].reverse().map((event) => (
            <li key={event.id}>
              <span className="wx-bot-item-event-kind">{event.kind}</span>
              <span className="wx-bot-item-event-text">{eventLabel(event)}</span>
            </li>
          ))}
        </ul>
      </div>

      {error !== null ? <div className="wx-bot-item-error">{error}</div> : null}
    </div>
  )
}
