/**
 * A2：回合变更汇总卡（挂在 `conversation.chat.turnTail`，与官方操作条共存）。
 *
 * 数据来源 `session.turnChanges`：优先对比该回合起点 Git 工作区快照与下一回合快照
 * （或当前工作区），连 shell 命令改动的文件也能列出；非 Git 目录回退到工具调用记录。
 * 每个文件可展开为 P2 的真 Diff（含接受 / 撤销审阅按钮），也可一键在右栏打开文件。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { RichDiffCard } from './wexora-diff'
import { callRpc, getCurrentSessionSafe } from './diff-rpc-helpers'
import { openChangesTab, openPreviewTab } from '@/features/preview/right-panel-store'
import { getReviewMark, getReviewVersion, reviewItemKey, setReviewMarksBatch, subscribeReview } from './diff-review-store'
import { getCommentsVersion, listSessionComments, subscribeComments } from './diff-comment-store'
import { fileDiffStats, totalDiffStats } from './review-aggregate-utils'
import { ReviewCommentsBar } from './review-comments-bar'

export interface TurnChangeFile {
  path: string
  oldText: string | null
  newText: string
  status: 'added' | 'modified' | 'deleted'
  truncated?: boolean
}

export interface TurnChangesData {
  sessionId: string
  turn: number
  source: 'git' | 'events'
  files: TurnChangeFile[]
  totalFiles: number
}

// 会话内已拉取的回合变更缓存（虚拟化滚动卸载再挂回时直接命中，不重复跑 git diff）。
const cache = new Map<string, TurnChangesData>()
const CACHE_LIMIT = 120

export function clearTurnChangesCache(sessionId?: string): void {
  if (sessionId === undefined) {
    cache.clear()
    return
  }
  for (const key of cache.keys()) {
    if (key.startsWith(`${sessionId}:`)) cache.delete(key)
  }
}

function fileName(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function statusLabel(s: TurnChangeFile['status']): string {
  return s === 'added' ? translate(WEXORA_CHAT_NS, 'added') : s === 'deleted' ? translate(WEXORA_CHAT_NS, 'deleted') : translate(WEXORA_CHAT_NS, 'modified2')
}

export function TurnChangesCard(props: {
  turn?: number | { turn?: number }
  sessionId?: string
  useSession?: (selector: (snapshot: any) => any) => any
}): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const turn = typeof props.turn === 'number' ? props.turn : typeof props.turn?.turn === 'number' ? props.turn.turn : undefined
  const sessionId = props.sessionId ?? getCurrentSessionSafe()
  const running = props.useSession?.((snapshot: any) => Boolean(snapshot?.running)) ?? false
  const cacheKey = sessionId !== undefined && turn !== undefined ? `${sessionId}:${turn}` : ''

  const [data, setData] = React.useState<TurnChangesData | null>(() => (cacheKey.length > 0 ? cache.get(cacheKey) ?? null : null))
  const [open, setOpen] = React.useState(false)
  const [expandedPaths, setExpandedPaths] = React.useState<Set<string>>(() => new Set())
  const [loading, setLoading] = React.useState(false)
  const prevRunningRef = React.useRef(running)
  const [runEpoch, setRunEpoch] = React.useState(0)

  // 本轮结束（running true → false）后重新拉取最终变更。
  React.useEffect(() => {
    const prev = prevRunningRef.current
    prevRunningRef.current = running
    if (prev && !running) {
      if (cacheKey.length > 0) cache.delete(cacheKey)
      setRunEpoch((n) => n + 1)
    }
  }, [running, cacheKey])

  React.useEffect(() => {
    if (sessionId === undefined || turn === undefined || running) return undefined
    const key = `${sessionId}:${turn}`
    const cached = cache.get(key)
    if (cached !== undefined && runEpoch === 0) {
      setData(cached)
      return undefined
    }
    let alive = true
    setLoading(true)
    callRpc('session.turnChanges', { sessionId, turn })
      .then((res) => {
        if (!alive) return
        const parsed = res as TurnChangesData
        if (cache.size >= CACHE_LIMIT) {
          const first = cache.keys().next().value
          if (first !== undefined) cache.delete(first)
        }
        cache.set(key, parsed)
        setData(parsed)
      })
      .catch(() => {
        if (alive && cached === undefined) setData(null)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [sessionId, turn, running, runEpoch])

  const reviewVersion = React.useSyncExternalStore(subscribeReview, getReviewVersion, getReviewVersion)
  const commentsVersion = React.useSyncExternalStore(subscribeComments, getCommentsVersion, getCommentsVersion)

  const totals = React.useMemo(() => (data === null ? { added: 0, removed: 0 } : totalDiffStats(data.files)), [data])
  const perFileStats = React.useMemo(() => {
    const map = new Map<string, { added: number; removed: number }>()
    for (const f of data?.files ?? []) map.set(f.path, fileDiffStats(f))
    return map
  }, [data])

  const sessionComments = React.useMemo(() => {
    void commentsVersion
    return sessionId !== undefined ? listSessionComments(sessionId) : []
  }, [commentsVersion, sessionId])

  if (sessionId === undefined || turn === undefined) return null
  if (data === null || data.files.length === 0) return null

  const reviewedCount = (() => {
    void reviewVersion
    let count = 0
    for (const f of data.files) {
      if (getReviewMark(reviewItemKey(sessionId, f.path, f.oldText, f.newText)) !== undefined) count += 1
    }
    return count
  })()

  const toggleFile = (path: string): void => {
    setExpandedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const allExpanded = data.files.every((f) => expandedPaths.has(f.path))

  return (
    <div className="wx-turnchanges" data-source={data.source}>
      <div className="wx-turnchanges__bar">
        <button
          type="button"
          className="wx-turnchanges__toggle"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <P.IconChevronDownOutline14 /> : <P.IconChevronRightOutline14 />}
          <span className="wx-turnchanges__title">{tUi('turnChanges')}</span>
          <span className="wx-turnchanges__count">{data.totalFiles} {tUi('files')}</span>
          <span className="wx-diff-badge-add">+{totals.added}</span>
          <span className="wx-diff-badge-del">-{totals.removed}</span>
          <span className="wx-turnchanges__reviewed">{tUi('reviewedProgress', { done: reviewedCount, total: data.files.length })}</span>
        </button>
        <span className="wx-codecard-spacer" />
        {data.source === 'events' && <span className="wx-turnchanges__hint">{tUi('groupedByTool')}</span>}
        {sessionComments.length > 0 && (
          <span className="wx-comment-pill">💬 {sessionComments.length}</span>
        )}
        {open && (
          <button
            type="button"
            className="wx-codecard-btn"
            onClick={() => {
              const mark = reviewedCount === data.files.length ? undefined : 'accepted'
              setReviewMarksBatch(
                data.files.map((f) => [reviewItemKey(sessionId, f.path, f.oldText, f.newText), mark] as const),
              )
            }}
          >
            {reviewedCount === data.files.length ? tUi('resetReview') : tUi('markAllReviewed')}
          </button>
        )}
        {open && data.files.length > 1 && (
          <button
            type="button"
            className="wx-codecard-btn"
            onClick={() => setExpandedPaths(allExpanded ? new Set() : new Set(data.files.map((f) => f.path)))}
          >
            {allExpanded ? tUi('collapseAll') : tUi('expandAll')}
          </button>
        )}
        <button
          type="button"
          className="wx-codecard-btn"
          title={tUi('rescanFileDiffsForThis')}
          onClick={() => {
            cache.delete(`${sessionId}:${turn}`)
            setRunEpoch((n) => n + 1)
          }}
        >
          <P.IconRefreshOutline14 />
        </button>
        <button
          type="button"
          className="wx-codecard-btn wx-turnchanges__viewall"
          onClick={() => openChangesTab(sessionId, turn)}
        >
          {tUi('viewAll')}</button>
      </div>

      {open && (
        <div className="wx-turnchanges__list">
          {data.files.map((f) => {
            const expanded = expandedPaths.has(f.path)
            const stats = perFileStats.get(f.path) ?? { added: 0, removed: 0 }
            const mark = getReviewMark(reviewItemKey(sessionId, f.path, f.oldText, f.newText))
            const fileComments = sessionComments.filter((c) => c.path === f.path).length
            return (
              <div key={f.path} className="wx-turnchanges__file" data-open={expanded || undefined}>
                <div className="wx-turnchanges__filerow">
                  <button
                    type="button"
                    className="wx-turnchanges__filetoggle"
                    onClick={() => toggleFile(f.path)}
                    aria-expanded={expanded}
                  >
                    {expanded ? <P.IconChevronDownOutline14 /> : <P.IconChevronRightOutline14 />}
                    <span className="wx-turnchanges__status" data-status={f.status}>
                      {statusLabel(f.status)}
                    </span>
                    <span className="wx-turnchanges__path" title={f.path}>
                      {f.path}
                    </span>
                    <span className="wx-diff-badge-add">+{stats.added}</span>
                    <span className="wx-diff-badge-del">-{stats.removed}</span>
                  </button>
                  {mark !== undefined && (
                    <span className="wx-review-pill" data-mark={mark}>
                      {mark === 'accepted' ? tUi('reviewedMark') : tUi('revertedMark')}
                    </span>
                  )}
                  {fileComments > 0 && <span className="wx-comment-pill">💬 {fileComments}</span>}
                  <button
                    type="button"
                    className="wx-codecard-btn"
                    onClick={() => openPreviewTab(f.path, sessionId, fileName(f.path))}
                  >
                    {tUi('openFile')}</button>
                </div>
                {expanded && (
                  <div className="wx-turnchanges__diff">
                    {f.truncated ? (
                      <div className="wx-turnchanges__bigfile">{tUi('fileExceedsAutoDiffSize')}</div>
                    ) : (
                      <RichDiffCard hunk={{ path: f.path, oldText: f.oldText, newText: f.newText }} sessionId={sessionId} />
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {data.totalFiles > data.files.length && (
            <div className="wx-turnchanges__more">{tUi('showingFirst')}{' '}{data.files.length} {tUi('filesFullChangesAreAvailable')}</div>
          )}
        </div>
      )}
      {/* 跨文件行级批注汇总栏：即使收起文件列表也保留待发批注入口 */}
      <ReviewCommentsBar sessionId={sessionId} />
    </div>
  )
}
