/**
 * 右栏「变更审阅」页（清单第 2 项：Diff 变更摘要卡 → 查看全部右栏审阅页）。
 *
 * 两种范围：
 *   - 单轮：读取 `session.turnChanges`（优先 Git 回合快照差集，含 shell 改动；
 *     非 Git 回退工具调用记录）；
 *   - 累计净变更：汇总最近至多 30 轮的变更并按文件合并净额（改回原样的文件自动剔除）。
 *
 * 每个文件展开为共享的 `RichDiffCard`（支持行级 `+` 批注、接受标记、安全撤销、
 * 统一/并排切换），底部钉住 `ReviewCommentsBar` 汇总所有文件的批注一次发回会话。
 */

import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { translate, useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import { RichDiffCard } from './wexora-diff'
import { callRpc } from './diff-rpc-helpers'
import { getCurrentSession, openPreviewTab } from '@/features/preview/right-panel-store'
import { getReviewMark, getReviewVersion, reviewItemKey, setReviewMarksBatch, subscribeReview } from './diff-review-store'
import { getCommentsVersion, listSessionComments, subscribeComments } from './diff-comment-store'
import { mergeTurnChangeFiles, totalDiffStats, fileDiffStats } from './review-aggregate-utils'
import type { TurnChangeFile, TurnChangesData } from './turn-changes-card'
import { ReviewCommentsBar } from './review-comments-bar'

const MAX_AGGREGATE_TURNS = 30

function statusText(s: TurnChangeFile['status']): string {
  return s === 'added'
    ? translate(WEXORA_CHAT_NS, 'added')
    : s === 'deleted'
      ? translate(WEXORA_CHAT_NS, 'deleted')
      : translate(WEXORA_CHAT_NS, 'modified2')
}

function fileName(p: string): string {
  return p.split(/[\\/]/).pop() || p
}

export function ChangesTab({
  sessionId: propSessionId,
  turn: propTurn,
}: {
  sessionId?: string
  turn?: number
}): React.JSX.Element {
  const t = useT(WEXORA_CHAT_NS)
  const sessionId = propSessionId ?? getCurrentSession()
  const [scope, setScope] = React.useState<'turn' | 'all'>('turn')
  const [turns, setTurns] = React.useState<number[]>([])
  const [selectedTurn, setSelectedTurn] = React.useState<number | undefined>(propTurn)
  const [files, setFiles] = React.useState<TurnChangeFile[]>([])
  const [loading, setLoading] = React.useState(true)
  const [collapsedPaths, setCollapsedPaths] = React.useState<Set<string>>(() => new Set())
  const [runEpoch, setRunEpoch] = React.useState(0)

  const reviewVersion = React.useSyncExternalStore(subscribeReview, getReviewVersion, getReviewVersion)
  const commentsVersion = React.useSyncExternalStore(subscribeComments, getCommentsVersion, getCommentsVersion)

  // 外部再次点「查看全部」指定轮次时同步定位到该轮单轮视图。
  React.useEffect(() => {
    if (propTurn !== undefined) {
      setSelectedTurn(propTurn)
      setScope('turn')
    }
  }, [propTurn, sessionId])

  // 发现会话内的轮次列表（按轮号降序）。
  React.useEffect(() => {
    if (sessionId === undefined) return undefined
    let alive = true
    callRpc('session.history', { sessionId })
      .then((raw) => {
        if (!alive) return
        const events = (raw as { events?: Array<{ event?: { type?: string; data?: { turn?: unknown } } }> })?.events ?? []
        const found = new Set<number>()
        for (const entry of events) {
          if (entry.event?.type === 'turn/start' && typeof entry.event.data?.turn === 'number') {
            found.add(entry.event.data.turn)
          }
        }
        const list = [...found].sort((a, b) => b - a)
        setTurns(list)
        setSelectedTurn((prev) => (prev !== undefined ? prev : (list[0] ?? undefined)))
      })
      .catch(() => {
        /* 历史拉取失败时仍可用 propTurn / 手动轮号 */
      })
    return () => {
      alive = false
    }
  }, [sessionId, runEpoch])

  const effectiveTurn = selectedTurn ?? turns[0]

  // 拉取所选范围变更文件。
  React.useEffect(() => {
    if (sessionId === undefined) {
      setFiles([])
      setLoading(false)
      return undefined
    }
    let alive = true
    setLoading(true)

    const load = async (): Promise<TurnChangeFile[]> => {
      if (scope === 'turn') {
        const targetTurn = effectiveTurn
        if (targetTurn === undefined) return []
        const res = (await callRpc('session.turnChanges', { sessionId, turn: targetTurn })) as TurnChangesData
        return res?.files ?? []
      }
      const candidates = turns.slice(0, MAX_AGGREGATE_TURNS)
      const results = await Promise.all(
        candidates.map((turn) =>
          callRpc('session.turnChanges', { sessionId, turn })
            .then((res) => ({ turn, files: ((res as TurnChangesData)?.files ?? []) as TurnChangeFile[] }))
            .catch(() => ({ turn, files: [] as TurnChangeFile[] })),
        ),
      )
      results.sort((a, b) => a.turn - b.turn)
      return mergeTurnChangeFiles(results.map((r) => r.files))
    }

    void load()
      .then((list) => {
        if (!alive) return
        setFiles(list)
        // 默认展开前 8 个文件，超出的折叠保持列表轻量
        setCollapsedPaths(new Set(list.slice(8).map((f) => f.path)))
      })
      .catch(() => {
        if (alive) setFiles([])
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [sessionId, scope, effectiveTurn, turns, runEpoch])

  const totals = React.useMemo(() => totalDiffStats(files), [files])
  const reviewedCount = React.useMemo(() => {
    void reviewVersion
    if (sessionId === undefined) return 0
    let count = 0
    for (const f of files) {
      const mark = getReviewMark(reviewItemKey(sessionId, f.path, f.oldText, f.newText))
      if (mark !== undefined) count += 1
    }
    return count
  }, [files, reviewVersion, sessionId])

  const pendingComments = React.useMemo(() => {
    void commentsVersion
    return sessionId !== undefined ? listSessionComments(sessionId) : []
  }, [commentsVersion, sessionId])

  if (sessionId === undefined) {
    return <div className="wx-changes-tab__empty">{t('changesEmpty')}</div>
  }

  const markAllReviewed = (): void => {
    const entries: Array<readonly [string, 'accepted' | undefined]> = files.map((f) => [
      reviewItemKey(sessionId, f.path, f.oldText, f.newText),
      reviewedCount === files.length ? undefined : 'accepted',
    ])
    setReviewMarksBatch(entries)
  }

  return (
    <div className="wx-changes-tab" data-wexora-changes="">
      <div className="wx-changes-tab__toolbar">
        <div className="wx-changes-tab__scopes" role="group" aria-label="变更范围">
          <button
            type="button"
            data-active={scope === 'turn' || undefined}
            onClick={() => setScope('turn')}
          >
            {t('changesScopeTurn')}
          </button>
          <button
            type="button"
            data-active={scope === 'all' || undefined}
            onClick={() => setScope('all')}
          >
            {t('changesScopeAll')}
          </button>
        </div>
        {scope === 'turn' && (turns.length > 0 || selectedTurn !== undefined) && (
          <select
            className="wx-changes-tab__turnSelect"
            aria-label={t('changesScopeTurn')}
            value={selectedTurn ?? turns[0] ?? ''}
            onChange={(e) => setSelectedTurn(Number(e.target.value))}
          >
            {(turns.length > 0 ? turns : [selectedTurn!]).map((turn) => (
              <option key={turn} value={turn}>
                {t('changesTurnOption', { turn })}
              </option>
            ))}
          </select>
        )}
        <span className="wx-codecard-spacer" />
        <button
          type="button"
          className="wx-codecard-btn"
          disabled={files.length === 0}
          onClick={markAllReviewed}
        >
          {reviewedCount === files.length && files.length > 0 ? t('resetReview') : t('markAllReviewed')}
        </button>
        <button
          type="button"
          className="wx-codecard-btn"
          title={t('rescanFileDiffsForThis')}
          aria-label={t('rescanFileDiffsForThis')}
          onClick={() => setRunEpoch((n) => n + 1)}
        >
          <P.IconRefreshOutline14 />
        </button>
      </div>

      <div className="wx-changes-tab__meta">
        <span>
          <strong>{files.length}</strong> {t('files')}
        </span>
        <span className="wx-diff-badge-add">+{totals.added}</span>
        <span className="wx-diff-badge-del">-{totals.removed}</span>
        <span className="wx-changes-tab__sep">·</span>
        <span>{t('reviewedProgress', { done: reviewedCount, total: files.length })}</span>
        {pendingComments.length > 0 && (
          <>
            <span className="wx-changes-tab__sep">·</span>
            <span className="wx-changes-tab__commentCount">
              {t('pendingComments', { count: pendingComments.length })}
            </span>
          </>
        )}
      </div>
      <div className="wx-changes-tab__hint">{t('changesScopeHint')}</div>

      <div className="wx-changes-tab__list">
        {loading ? (
          <div className="wx-changes-tab__empty">{t('changesLoading')}</div>
        ) : files.length === 0 ? (
          <div className="wx-changes-tab__empty">{t('changesEmpty')}</div>
        ) : (
          files.map((f) => {
            const collapsed = collapsedPaths.has(f.path)
            const stats = fileDiffStats(f)
            const key = reviewItemKey(sessionId, f.path, f.oldText, f.newText)
            const mark = getReviewMark(key)
            const fileCommentCount = pendingComments.filter((c) => c.path === f.path).length
            return (
              <section key={f.path} className="wx-changes-tab__file" data-collapsed={collapsed || undefined}>
                <div className="wx-changes-tab__fileHead">
                  <button
                    type="button"
                    className="wx-turnchanges__filetoggle"
                    aria-expanded={!collapsed}
                    onClick={() =>
                      setCollapsedPaths((prev) => {
                        const next = new Set(prev)
                        if (next.has(f.path)) next.delete(f.path)
                        else next.add(f.path)
                        return next
                      })
                    }
                  >
                    {collapsed ? <P.IconChevronRightOutline14 /> : <P.IconChevronDownOutline14 />}
                    <span className="wx-turnchanges__status" data-status={f.status}>
                      {statusText(f.status)}
                    </span>
                    <span className="wx-turnchanges__path" title={f.path}>
                      {f.path}
                    </span>
                    <span className="wx-diff-badge-add">+{stats.added}</span>
                    <span className="wx-diff-badge-del">-{stats.removed}</span>
                  </button>
                  {mark !== undefined && (
                    <span className="wx-review-pill" data-mark={mark}>
                      {mark === 'accepted' ? t('reviewedMark') : t('revertedMark')}
                    </span>
                  )}
                  {fileCommentCount > 0 && <span className="wx-comment-pill">💬 {fileCommentCount}</span>}
                  <button
                    type="button"
                    className="wx-codecard-btn"
                    onClick={() => openPreviewTab(f.path, sessionId, fileName(f.path))}
                  >
                    {t('openFile')}
                  </button>
                </div>
                {!collapsed && (
                  <div className="wx-changes-tab__fileBody">
                    {f.truncated ? (
                      <div className="wx-turnchanges__bigfile">{t('fileExceedsAutoDiffSize')}</div>
                    ) : (
                      <RichDiffCard hunk={{ path: f.path, oldText: f.oldText, newText: f.newText }} sessionId={sessionId} />
                    )}
                  </div>
                )}
              </section>
            )
          })
        )}
      </div>

      <div className="wx-changes-tab__footer">
        <ReviewCommentsBar sessionId={sessionId} />
      </div>
    </div>
  )
}
