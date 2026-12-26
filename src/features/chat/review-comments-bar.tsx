/**
 * 跨文件行级批注汇总栏（清单第 2 项）。
 *
 * 订阅 `diff-comment-store`，把当前会话所有未发送批注（无论写在工具卡、回合末
 * 变更卡还是右栏「变更审阅」页）汇总成一条可折叠列表，支持逐条删除、附加补充说明，
 * 一键通过 `session.prompt`（`mode: 'queue'` 下一轮排队，不打断正在跑的命令）发回会话。
 * 发送成功后清除已发送批注草稿，避免重复发送。
 */

import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import { callRpc } from './diff-rpc-helpers'
import {
  clearSessionComments,
  getCommentsVersion,
  listSessionComments,
  removeCardComment,
  subscribeComments,
} from './diff-comment-store'
import { buildAggregatedCommentsPrompt } from './review-aggregate-utils'

function shortPath(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts.length > 2 ? parts.slice(-2).join('/') : path
}

export function ReviewCommentsBar({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const t = useT(WEXORA_CHAT_NS)
  const version = React.useSyncExternalStore(subscribeComments, getCommentsVersion, getCommentsVersion)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- version 是评论存储的外部递增版本号，变化即需重算快照
  const comments = React.useMemo(() => listSessionComments(sessionId), [sessionId, version])
  const [expanded, setExpanded] = React.useState(false)
  const [note, setNote] = React.useState('')
  const [sending, setSending] = React.useState(false)
  const [toast, setToast] = React.useState<string | null>(null)
  const [error, setError] = React.useState(false)
  const timerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => () => window.clearTimeout(timerRef.current), [])

  if (comments.length === 0 && toast === null) return null

  const fileCount = new Set(comments.map((c) => c.path)).size

  const send = async (): Promise<void> => {
    if (sending || comments.length === 0) return
    setSending(true)
    setToast(null)
    setError(false)
    try {
      await callRpc('session.prompt', {
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: buildAggregatedCommentsPrompt(comments, note) }],
      })
      clearSessionComments(sessionId)
      setNote('')
      setExpanded(false)
      setToast(t('commentsSentToast', { count: comments.length }))
      timerRef.current = window.setTimeout(() => setToast(null), 3500)
    } catch (err) {
      setError(true)
      setToast(err instanceof Error ? err.message : String(err))
      timerRef.current = window.setTimeout(() => {
        setToast(null)
        setError(false)
      }, 5000)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="wx-review-comments-bar" data-expanded={expanded || undefined} data-error={error || undefined}>
      {toast !== null && comments.length === 0 ? (
        <div className="wx-review-comments-bar__toast">{toast}</div>
      ) : (
        <>
          <div className="wx-review-comments-bar__main">
            <button
              type="button"
              className="wx-review-comments-bar__count"
              aria-expanded={expanded}
              title={expanded ? t('collapseCommentsPreview') : t('expandCommentsPreview')}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <P.IconChevronDownOutline14 /> : <P.IconChevronRightOutline14 />}
              <span>{t('commentsBarTitle', { count: comments.length, files: fileCount })}</span>
            </button>
            <input
              type="text"
              className="wx-review-comments-bar__note"
              value={note}
              placeholder={t('extraNotePlaceholder')}
              onChange={(e) => setNote(e.target.value)}
            />
            <button
              type="button"
              className="wx-codecard-btn wx-review-comments-bar__send"
              disabled={sending}
              onClick={() => void send()}
            >
              {sending ? t('sending') : t('sendCommentsAction')}
            </button>
            <button
              type="button"
              className="wx-codecard-btn"
              onClick={() => clearSessionComments(sessionId)}
            >
              {t('clearAllComments')}
            </button>
          </div>
          {error && toast !== null && <div className="wx-review-comments-bar__error">{toast}</div>}
          {expanded && (
            <ul className="wx-review-comments-bar__list">
              {comments.map((c) => (
                <li key={`${c.ownerKey}:${c.id}`} className="wx-review-comments-bar__item">
                  <span className="wx-review-comments-bar__loc" title={c.path}>
                    {shortPath(c.path)} · {c.label}
                  </span>
                  <span className="wx-review-comments-bar__text">{c.text}</span>
                  <button
                    type="button"
                    className="wx-dtable-btn"
                    aria-label={t('delete')}
                    onClick={() => removeCardComment(c.ownerKey, c.id)}
                  >
                    {t('delete')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}
