/**
 * A3：Side Chat 侧边支线聊天标签页（右栏 `kind: 'chat'`）。
 *
 * 绑定独立的支线 `sessionId`（由 `session.forkForSideChat` 从主会话分叉产生）：
 *   - 主对话继续在原会话里跑，支线可以在右栏并行提问讨论（模型共享分叉点前的上下文）；
 *   - 消息流走 `session.history`（首屏 `maxMessages: 80` 窗口 + 顶部「加载更早」分页），
 *     运行期间每 2s 轮询最新窗口与 `session.state`，回合结束后自动对齐事件流（兼容回滚/压缩）；
 *   - 支持「在主窗口打开」（把支线变成完整主会话）与「查看源会话」跳转。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc, openSessionById } from '@/features/chat/rpc-bridge'
import { WexoraMarkdown } from '@/features/chat/wexora-markdown'
import { buildSideChatItems, type SideEventLike } from '@/features/chat/side-chat-model'
import { usePoll } from '@/features/shared/use-poll'

interface SideToolItem {
  seq: number
  callId: string
  name: string
  summary: string
  resultText: string
  isError: boolean
  done: boolean
}

function toolIconOf(name: string): React.JSX.Element {
  if (/read|search|grep|glob|find|list/i.test(name)) return <P.IconSearchOutline16 size={14} />
  if (/fetch|http|web|browse/i.test(name)) return <P.IconGlobeOutline14 size={14} />
  return <P.IconEditOutline16 size={14} />
}

function SideToolRow({ item }: { item: SideToolItem }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const [open, setOpen] = React.useState(false)
  const statusText = item.isError ? tUi('failed') : item.done ? tUi('done2') : tUi('running')
  return (
    <div className="wx-sidechat-tool" data-error={item.isError || undefined} data-running={!item.done || undefined}>
      <P.DisclosureRow
        icon={toolIconOf(item.name)}
        title={item.name}
        open={open}
        expandable
        expandOnRowClick
        onToggle={() => setOpen((v) => !v)}
        collapsedContent={
          <span className="wx-dsummary-wrap">
            {item.summary.length > 0 && (
              <>
                <span className="wx-dsep" aria-hidden="true" />
                <span className="wx-dsummary">{item.summary}</span>
              </>
            )}
            <span className="wx-sidechat-tool__status">{statusText}</span>
          </span>
        }
      >
        {item.resultText.length > 0 && <pre className="wx-sidechat-tool__out">{item.resultText.slice(0, 6000)}</pre>}
      </P.DisclosureRow>
    </div>
  )
}

export function SideChatTab(props: { sessionId?: string; title?: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const sessionId = props.sessionId ?? ''
  const [windowEvents, setWindowEvents] = React.useState<SideEventLike[]>([])
  const [olderEvents, setOlderEvents] = React.useState<SideEventLike[]>([])
  const [hasMore, setHasMore] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const [loadingOlder, setLoadingOlder] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [sending, setSending] = React.useState(false)
  const [error, setError] = React.useState('')
  const [parentId, setParentId] = React.useState<string | undefined>(undefined)
  const [sessionTitle, setSessionTitle] = React.useState<string>(props.title ?? '支线聊天')
  const [cwd, setCwd] = React.useState<string | undefined>(undefined)

  const scrollRef = React.useRef<HTMLDivElement | null>(null)
  const stickBottomRef = React.useRef(true)
  const runningRef = React.useRef(false)

  const refreshWindow = React.useCallback(async (): Promise<void> => {
    if (sessionId.length === 0) return
    const [hist, st] = await Promise.all([
      callRpc('session.history', { sessionId, maxMessages: 80 }) as Promise<{
        events?: Array<{ event?: SideEventLike } | SideEventLike>
        hasMore?: boolean
      }>,
      callRpc('session.state', { sessionId }) as Promise<{ running?: boolean }>,
    ])
    const raw = Array.isArray(hist.events) ? hist.events : []
    const evs: SideEventLike[] = []
    for (const entry of raw) {
      const e = 'event' in entry && entry.event !== undefined ? entry.event : (entry as SideEventLike)
      if (e !== undefined && typeof e.seq === 'number') evs.push(e)
    }
    setWindowEvents(evs)
    setHasMore(Boolean(hist.hasMore))
    const isRunning = Boolean(st?.running)
    runningRef.current = isRunning
    setRunning(isRunning)
  }, [sessionId])

  // 初次加载 + 元信息（来源会话标题 / cwd）。
  React.useEffect(() => {
    if (sessionId.length === 0) return undefined
    let alive = true
    setWindowEvents([])
    setOlderEvents([])
    stickBottomRef.current = true
    refreshWindow().catch((err: unknown) => {
      if (alive) setError(err instanceof Error ? err.message : String(err))
    })
    void callRpc('session.list', {})
      .then((res) => {
        if (!alive) return
        const items = (res as { items?: Array<Record<string, any>> })?.items ?? []
        const me = items.find((s) => s.sessionId === sessionId)
        if (me !== undefined) {
          if (typeof me.parentSessionId === 'string') setParentId(me.parentSessionId)
          const t = me.projections?.values?.title
          if (typeof t === 'string' && t.length > 0) setSessionTitle(t.replace(/（分支）$/, ''))
          if (typeof me.cwd === 'string' && me.cwd.length > 0) setCwd(me.cwd)
        }
      })
      .catch(() => {
        /* 列表元信息失败不影响对话 */
      })

    return () => {
      alive = false
    }
  }, [sessionId, refreshWindow])

  // U-14：2s 窗口刷新走共享中枢（按 sessionId 独立 key，隐藏时跳过）。
  usePoll(`side-chat:${sessionId}`, refreshWindow, 2_000, { enabled: sessionId.length > 0 })

  const items = React.useMemo(() => {
    const minWindowSeq = windowEvents.length > 0 ? Math.min(...windowEvents.map((e) => e.seq)) : Number.POSITIVE_INFINITY
    const mergedMap = new Map<number, SideEventLike>()
    for (const e of olderEvents) {
      if (e.seq < minWindowSeq) mergedMap.set(e.seq, e)
    }
    for (const e of windowEvents) mergedMap.set(e.seq, e)
    return buildSideChatItems([...mergedMap.values()])
  }, [olderEvents, windowEvents])

  // 贴底时跟随最新消息滚动。
  React.useEffect(() => {
    const el = scrollRef.current
    if (el === null || !stickBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [items, running])

  const loadOlder = async (): Promise<void> => {
    if (loadingOlder || windowEvents.length === 0) return
    const minSeq = Math.min(...windowEvents.map((e) => e.seq))
    setLoadingOlder(true)
    try {
      const res = (await callRpc('session.history', { sessionId, beforeSeq: minSeq, maxMessages: 50 })) as {
        events?: Array<{ event?: SideEventLike } | SideEventLike>
      }
      const page: SideEventLike[] = []
      for (const entry of res.events ?? []) {
        const e = 'event' in entry && entry.event !== undefined ? entry.event : (entry as SideEventLike)
        if (e !== undefined && typeof e.seq === 'number') page.push(e)
      }
      setOlderEvents((prev) => {
        const map = new Map(prev.map((e) => [e.seq, e]))
        for (const e of page) map.set(e.seq, e)
        return [...map.values()]
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingOlder(false)
    }
  }

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (text.length === 0 || sending || sessionId.length === 0) return
    setSending(true)
    setError('')
    try {
      await callRpc('session.prompt', {
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      })
      setDraft('')
      setRunning(true)
      runningRef.current = true
      stickBottomRef.current = true
      window.setTimeout(() => void refreshWindow().catch(() => {}), 350)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const stop = (): void => {
    if (sessionId.length === 0) return
    void callRpc('session.cancel', { sessionId })
      .then(() => refreshWindow())
      .catch(() => {})
  }

  return (
    <div className="wx-sidechat" data-session={sessionId}>
      <div className="wx-sidechat__bar">
        <span className="wx-sidechat__badge">{tUi('branch')}</span>
        <span className="wx-sidechat__title" title={sessionTitle}>
          {sessionTitle}
        </span>
        <span className="wx-codecard-spacer" />
        {parentId !== undefined && (
          <button
            type="button"
            className="wx-codecard-btn"
            title={tUi('openSourceSessionInMain')}
            onClick={() => openSessionById(parentId)}
          >
            {tUi('sourceSession')}</button>
        )}
        <button
          type="button"
          className="wx-codecard-btn"
          title={tUi('openThisBranchAsA')}
          onClick={() => openSessionById(sessionId)}
        >
          {tUi('openInMainWindow')}</button>
      </div>

      <div
        ref={scrollRef}
        className="wx-sidechat__scroll"
        role="log"
        onScroll={(e) => {
          const el = e.currentTarget
          stickBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
        }}
      >
        {hasMore && (
          <div className="wx-sidechat__older">
            <button type="button" className="wx-codecard-btn" disabled={loadingOlder} onClick={() => void loadOlder()}>
              {loadingOlder ? tUi('loading2') : tUi('loadEarlierMessages')}
            </button>
          </div>
        )}
        {items.length === 0 && (
          <div className="wx-sidechat__empty">
            <P.IconNewChatOutline16 size={20} />
            <div>{tUi('typeBelowToContinueFrom')}</div>
            <span>{tUi('branchInheritsContextBeforeThe')}</span>
          </div>
        )}
        {items.map((item) => {
          if (item.kind === 'user') {
            return (
              <div key={`u-${item.seq}`} className="wx-sidechat__user">
                <div className="wx-sidechat__bubble">{item.text}</div>
              </div>
            )
          }
          if (item.kind === 'assistant') {
            return (
              <div key={`a-${item.seq}`} className="wx-sidechat__assistant">
                <WexoraMarkdown text={item.text} sessionId={sessionId} cwd={cwd} />
              </div>
            )
          }
          if (item.kind === 'tool') {
            return <SideToolRow key={`t-${item.callId}-${item.seq}`} item={item} />
          }
          return null
        })}
        {running && <div className="wx-sidechat__running">{tUi('generatingReplyInBranch')}</div>}
      </div>

      {error.length > 0 && (
        <div className="wx-sidechat__error" role="status">
          {error}
        </div>
      )}

      <div className="wx-sidechat__composer">
        <textarea
          value={draft}
          rows={2}
          placeholder={tUi('askInBranchEnterTo')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <div className="wx-sidechat__composerbar">
          <span className="wx-sidechat__tip">{tUi('independentFromMainChat')}</span>
          {running ? (
            <button type="button" className="wx-editor-btn" onClick={stop}>
              {tUi('stop')}</button>
          ) : null}
          <button
            type="button"
            className="wx-editor-btn wx-editor-btn--primary"
            disabled={draft.trim().length === 0 || sending}
            onClick={() => void send()}
          >
            <P.IconSendOutline14 />
            {tUi('send')}</button>
        </div>
      </div>
    </div>
  )
}
