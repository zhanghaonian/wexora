/**
 * 右栏「本对话大纲」页（清单第 12 项：长会话导航与产物中心）。
 *
 * 三段式结构（单栏纵向滚动，窄面板不横向溢出）：
 *   1. 当前 Todo 进度卡（进度条 + 状态列表 + Goal 目标行，投影轮询实时刷新）；
 *   2. 提问时间线（`user/message` 事件流，点击在官方消息流中平滑滚动定位并闪烁，
 *      若目标所在历史分页尚未加载到 DOM，自动点「加载更早」翻页重试）；
 *   3. 交付物汇总（复用 `produced.ts` 缓存，与对话尾交付物卡口径一致）。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { callPreviewRpc } from './rpc'
import {
  getCurrentSession,
  getRightPanel,
  openDeliverablesTab,
  openPreviewTab,
  subscribeRightPanel,
  toggleFullscreen,
} from './right-panel-store'
import { ensureProduced, getProducedVersion, producedTurns, subscribeProduced } from './produced'
import { baseName } from './deliverable-meta'
import { useT } from '@/features/i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import {
  buildOutlineItemsFromEvents,
  computeTodoProgress,
  extractLatestTodoWrite,
  filterOutlineItems,
  formatOutlineTime,
  mergeOutlineItems,
  parseGoalSummary,
  pickDomIndexForItem,
  type OutlineItem,
} from './outline-utils'

interface HistoryEntry {
  event?: { seq?: number }
}

interface HistoryResponse {
  events?: HistoryEntry[]
  hasMore?: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 与 chat-view-enhancer 同规则：优先取含消息流且 overflowY 可滚动的容器。 */
function findConversationScroller(): HTMLElement | null {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('div[data-conversation-scroll]')).filter(
    (el) => el.querySelector('[data-chat-flow-kind]') !== null,
  )
  for (const el of candidates) {
    const overflowY = window.getComputedStyle(el).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') return el
  }
  return candidates[0] ?? null
}

function flashTarget(el: HTMLElement): void {
  el.classList.remove('wx-outline-flash')
  // 强制 reflow 以便连续点击同一条目也能重放动画。
  void el.offsetWidth
  el.classList.add('wx-outline-flash')
  window.setTimeout(() => el.classList.remove('wx-outline-flash'), 2000)
}

/** 在对话区定位目标提问；未渲染出来时自动触发「加载更早」分页重试。 */
async function jumpToConversationItem(item: OutlineItem, allItems: readonly OutlineItem[]): Promise<boolean> {
  if (getRightPanel().fullscreen) toggleFullscreen()
  await sleep(120)
  const scroller = findConversationScroller()
  if (scroller === null) return false

  for (let attempt = 0; attempt < 10; attempt += 1) {
    const rows = Array.from(
      scroller.querySelectorAll<HTMLElement>('[data-chat-flow-kind="user"], [data-chat-flow-kind="steering"]'),
    )
    const domTexts = rows.map((row) => row.textContent ?? '')
    const idx = pickDomIndexForItem(allItems, item.seq, domTexts)
    if (idx >= 0 && rows[idx] !== undefined) {
      const target = rows[idx]!
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      flashTarget(target)
      return true
    }
    const olderBtn = scroller.querySelector<HTMLButtonElement>('div[class*="_older"] button')
    if (olderBtn === null) break
    olderBtn.click()
    await sleep(500)
  }
  return false
}

export function OutlineTab({ sessionId }: { sessionId?: string }): React.JSX.Element {
  const t = useT(WEXORA_PREVIEW_NS)
  const [liveSid, setLiveSid] = useState<string | undefined>(() => sessionId ?? getCurrentSession())
  useEffect(() => {
    setLiveSid(sessionId ?? getCurrentSession())
  }, [sessionId])

  const [items, setItems] = useState<OutlineItem[]>([])
  const [todosRaw, setTodosRaw] = useState<unknown>(null)
  const [goalRaw, setGoalRaw] = useState<unknown>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState('')
  const [activeSeq, setActiveSeq] = useState<number | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [todoCollapsed, setTodoCollapsed] = useState(false)

  const lastSeqRef = useRef(0)
  const lastTurnRef = useRef(1)
  const liveSidRef = useRef<string | undefined>(liveSid)
  useEffect(() => {
    liveSidRef.current = liveSid
  }, [liveSid])
  const aliveRef = useRef(true)
  const jumpingRef = useRef(false)
  const noticeTimerRef = useRef<number | undefined>(undefined)
  const activeTimerRef = useRef<number | undefined>(undefined)

  const producedVersion = useSyncExternalStore(subscribeProduced, getProducedVersion)

  const pullProjections = useCallback(async (sid: string): Promise<void> => {
    try {
      const proj = await callPreviewRpc<{ values?: Record<string, unknown> }>('session.projections', {
        sessionId: sid,
        keys: ['todos', 'goal'],
      })
      if (!aliveRef.current || proj?.values === undefined) return
      if ('todos' in proj.values) setTodosRaw(proj.values.todos ?? null)
      if ('goal' in proj.values) setGoalRaw(proj.values.goal ?? null)
    } catch {
      /* 投影读取失败时保留旧值 */
    }
  }, [])

  const loadFull = useCallback(
    async (sid: string, showSpinner: boolean): Promise<void> => {
      if (showSpinner) setRefreshing(true)
      try {
        const res = await callPreviewRpc<HistoryResponse>('session.history', { sessionId: sid })
        if (!aliveRef.current) return
        const entries = res?.events ?? []
        const built = buildOutlineItemsFromEvents(entries)
        let maxSeq = 0
        let maxTurn = 1
        for (const entry of entries) {
          const seq = entry?.event?.seq
          if (typeof seq === 'number' && seq > maxSeq) maxSeq = seq
        }
        for (const item of built) {
          if (item.turn > maxTurn) maxTurn = item.turn
        }
        lastSeqRef.current = maxSeq
        lastTurnRef.current = maxTurn
        setItems(built)
        const fallbackTodos = extractLatestTodoWrite(entries)
        if (fallbackTodos !== undefined) setTodosRaw(fallbackTodos)
        void ensureProduced(sid)
        await pullProjections(sid)
      } catch {
        /* 网络抖动时保留已有大纲 */
      } finally {
        if (aliveRef.current) {
          setLoading(false)
          if (showSpinner) setRefreshing(false)
        }
      }
    },
    [pullProjections],
  )

  // 初次加载 + 定时增量轮询（仅页面可见时），同时跟踪会话切换。
  useEffect(() => {
    aliveRef.current = true
    const sid = sessionId ?? getCurrentSession()
    setLiveSid(sid)
    lastSeqRef.current = 0
    lastTurnRef.current = 1
    setItems([])
    setTodosRaw(null)
    setGoalRaw(null)
    setLoading(true)
    if (sid !== undefined) void loadFull(sid, false)
    else setLoading(false)

    // 会话回退截断后，旧增量游标增量合并不会删除已被截掉的条目，必须全量重载一次。
    const onRollback = (event: Event): void => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId !== undefined && detail.sessionId !== liveSidRef.current) return
      const sidNow = liveSidRef.current
      if (sidNow !== undefined) void loadFull(sidNow, false)
    }
    window.addEventListener('wexora:session-rolled-back', onRollback)

    const timer = window.setInterval(() => {
      const currentSid = getCurrentSession()
      if (sessionId === undefined && currentSid !== liveSidRef.current) {
        setLiveSid(currentSid)
        if (currentSid !== undefined) void loadFull(currentSid, false)
        return
      }
      if (document.hidden) return
      const activeSid = liveSidRef.current
      if (activeSid === undefined) return
      void (async () => {
        try {
          const res = await callPreviewRpc<HistoryResponse>('session.history', {
            sessionId: activeSid,
            sinceSeq: lastSeqRef.current,
          })
          if (!aliveRef.current) return
          const entries = res?.events ?? []
          if (entries.length > 0) {
            let maxSeq = lastSeqRef.current
            for (const entry of entries) {
              const ev = entry?.event as { seq?: number; type?: string; data?: { turn?: number } } | undefined
              if (typeof ev?.seq === 'number' && ev.seq > maxSeq) maxSeq = ev.seq
              if (ev?.type === 'turn/start' && typeof ev.data?.turn === 'number') {
                lastTurnRef.current = ev.data.turn
              }
            }
            lastSeqRef.current = maxSeq
            const incoming = buildOutlineItemsFromEvents(entries, lastTurnRef.current)
            if (incoming.length > 0) {
              lastTurnRef.current = Math.max(lastTurnRef.current, incoming[incoming.length - 1]!.turn)
              setItems((prev) => mergeOutlineItems(prev, incoming).items)
            }
            void ensureProduced(activeSid)
          }
          await pullProjections(activeSid)
        } catch {
          /* 下轮再试 */
        }
      })()
    }, 4000)

    return () => {
      aliveRef.current = false
      window.removeEventListener('wexora:session-rolled-back', onRollback)
      window.clearInterval(timer)
      if (noticeTimerRef.current !== undefined) window.clearTimeout(noticeTimerRef.current)
      if (activeTimerRef.current !== undefined) window.clearTimeout(activeTimerRef.current)
    }
  }, [sessionId, loadFull, pullProjections])

  const todoProgress = useMemo(() => computeTodoProgress(todosRaw), [todosRaw])
  const goalSummary = useMemo(() => parseGoalSummary(goalRaw), [goalRaw])
  const filtered = useMemo(() => filterOutlineItems(items, query), [items, query])
  const seqIndexMap = useMemo(() => {
    const map = new Map<number, number>()
    items.forEach((item, idx) => map.set(item.seq, idx))
    return map
  }, [items])

  const { allFiles, countByTurn } = useMemo(() => {
    void producedVersion
    const groups = liveSid !== undefined ? producedTurns(liveSid) : []
    const byTurn = new Map<number, number>()
    for (const group of groups) byTurn.set(group.turn, group.paths.length)
    const seen = new Set<string>()
    const paths: string[] = []
    // 最近轮次的文件优先展示
    for (const group of [...groups].reverse()) {
      for (const path of [...group.paths].reverse()) {
        const key = path.replace(/\\/g, '/').toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        paths.push(path)
      }
    }
    return { allFiles: paths, countByTurn: byTurn }
  }, [liveSid, producedVersion])

  const handleJump = useCallback(
    async (item: OutlineItem): Promise<void> => {
      if (jumpingRef.current) return
      jumpingRef.current = true
      setActiveSeq(item.seq)
      if (noticeTimerRef.current !== undefined) window.clearTimeout(noticeTimerRef.current)
      setNotice(null)
      try {
        const ok = await jumpToConversationItem(item, items)
        if (!aliveRef.current) return
        if (!ok) {
          setNotice(t('outlineJumpFailed'))
          noticeTimerRef.current = window.setTimeout(() => {
            if (aliveRef.current) setNotice(null)
          }, 3000)
        }
      } finally {
        jumpingRef.current = false
      }
      if (activeTimerRef.current !== undefined) window.clearTimeout(activeTimerRef.current)
      activeTimerRef.current = window.setTimeout(() => {
        if (aliveRef.current) setActiveSeq(null)
      }, 2000)
    },
    [items, t],
  )

  const scrollListRef = useRef<HTMLDivElement | null>(null)

  return (
    <div className="wxrp-outline" data-wexora-outline="">
      {/* 1. Todo / Goal 进度卡 */}
      <section className="wxol-card">
        <button
          type="button"
          className="wxol-cardHead wxol-cardHeadBtn"
          onClick={() => setTodoCollapsed((v) => !v)}
          aria-expanded={!todoCollapsed}
        >
          <span className="wxol-cardTitle">{t('outlineTodoTitle')}</span>
          {todoProgress.total > 0 && (
            <span className="wxol-countPill">
              {todoProgress.completed}/{todoProgress.total}
            </span>
          )}
          <svg
            className="wxol-chevron"
            data-collapsed={todoCollapsed || undefined}
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 4.5l3 3 3-3" />
          </svg>
        </button>
        {todoProgress.total > 0 && (
          <div className="wxol-progressTrack" aria-hidden="true">
            <div className="wxol-progressBar" style={{ width: `${todoProgress.percent}%` }} />
          </div>
        )}
        {!todoCollapsed && (
          <>
            {goalSummary !== null && (
              <div className="wxol-goalRow" title={goalSummary.objective}>
                <span className="wxol-goalTag">{t('outlineGoalLabel')}</span>
                <span className="wxol-goalText">{goalSummary.objective}</span>
              </div>
            )}
            {todoProgress.total === 0 ? (
              <div className="wxol-emptyLine">{t('outlineTodoEmpty')}</div>
            ) : (
              <ul className="wxol-todoList">
                {todoProgress.items.map((todo, i) => (
                  <li key={`${i}:${todo.content}`} className="wxol-todoItem" data-status={todo.status}>
                    <span className="wxol-todoIcon" aria-hidden="true">
                      {todo.status === 'completed' ? (
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="7" cy="7" r="5.6" fill="currentColor" fillOpacity="0.14" />
                          <path d="M4.5 7.2l1.7 1.7 3.3-3.6" />
                        </svg>
                      ) : todo.status === 'in_progress' ? (
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
                          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeOpacity="0.3" strokeWidth="1.5" />
                          <path d="M7 1.5a5.5 5.5 0 015.5 5.5H7z" fill="currentColor" />
                          <circle cx="7" cy="7" r="2" fill="currentColor" />
                        </svg>
                      ) : (
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4">
                          <circle cx="7" cy="7" r="5.2" />
                        </svg>
                      )}
                    </span>
                    <span className="wxol-todoText">{todo.content}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      {/* 2. 提问时间线 */}
      <section className="wxol-outlineSection">
        <div className="wxol-cardHead wxol-timelineHead">
          <span className="wxol-cardTitle">
            {t('outlinePromptsTitle')}
            {items.length > 0 && <span className="wxol-headTotal">{items.length}</span>}
          </span>
          <button
            type="button"
            className="wxol-miniBtn"
            disabled={refreshing || liveSid === undefined}
            onClick={() => {
              if (liveSid !== undefined) void loadFull(liveSid, true)
            }}
          >
            {refreshing ? t('outlineRefreshing') : t('outlineRefresh')}
          </button>
          <button
            type="button"
            className="wxol-miniBtn"
            disabled={items.length === 0}
            onClick={() => {
              const el = scrollListRef.current
              if (el !== null) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
            }}
          >
            {t('outlineLatest')}
          </button>
        </div>
        <input
          type="search"
          className="wxol-search"
          value={query}
          placeholder={t('outlineSearchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
        />
        {notice !== null && <div className="wxol-notice">{notice}</div>}
        <div className="wxol-timelineScroll" ref={scrollListRef}>
          {loading ? (
            <div className="wxol-emptyLine">{t('outlineLoading')}</div>
          ) : filtered.length === 0 ? (
            <div className="wxol-emptyLine">{query.trim().length > 0 ? t('outlineNoMatch') : t('outlineEmpty')}</div>
          ) : (
            <div className="wxol-timeline">
              {filtered.map((item) => {
                const seqIndex = seqIndexMap.get(item.seq) ?? 0
                const fileCount = countByTurn.get(item.turn) ?? 0
                return (
                  <button
                    key={`${item.seq}:${item.messageId}`}
                    type="button"
                    className={`wxol-item${activeSeq === item.seq ? ' is-active' : ''}`}
                    data-seq={item.seq}
                    title={t('outlineJumpedTip')}
                    onClick={() => void handleJump(item)}
                  >
                    <span className="wxol-itemMeta">
                      <span className="wxol-itemIndex">#{seqIndex + 1}</span>
                      {item.turn > 0 && (
                        <span className="wxol-itemTurn">{t('outlineTurnLabel', { turn: item.turn })}</span>
                      )}
                      <span className="wxol-itemTime">{formatOutlineTime(item.time)}</span>
                      {item.auto && <span className="wxol-autoTag">{t('outlineAutoTag')}</span>}
                      {fileCount > 0 && (
                        <span className="wxol-fileBadge" title={t('outlineTurnFilesTip', { count: fileCount })}>
                          {t('outlineTurnFiles', { count: fileCount })}
                        </span>
                      )}
                    </span>
                    <span className="wxol-itemText">{item.text}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </section>

      {/* 3. 交付物汇总 */}
      <section className="wxol-card">
        <div className="wxol-cardHead">
          <span className="wxol-cardTitle">{t('outlineDeliverablesTitle')}</span>
          {allFiles.length > 0 && (
            <>
              <span className="wxol-countPill">{allFiles.length}</span>
              <button
                type="button"
                className="wxol-linkBtn"
                onClick={() => openDeliverablesTab(liveSid)}
              >
                {t('outlineViewAll')} →
              </button>
            </>
          )}
        </div>
        {allFiles.length === 0 ? (
          <div className="wxol-emptyLine">{t('outlineNoDeliverables')}</div>
        ) : (
          <div className="wxol-fileList">
            {allFiles.slice(0, 6).map((path) => (
              <button
                key={path}
                type="button"
                className="wxol-fileRow"
                title={path}
                onClick={() => openPreviewTab(path, liveSid)}
              >
                <span className="wxol-fileDot" aria-hidden="true" />
                <span className="wxol-fileName">{baseName(path)}</span>
              </button>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
