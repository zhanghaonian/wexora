/**
 * 消息级操作与错误恢复（P1-4 + 视觉融合）：
 *   - 「编辑重发」「回滚到此」用 28×28 无边框圆形图标按钮（与官方复制/分叉按钮完全一致），
 *     通过 Portal 直接挂进官方 `MessageIconActions` 行里（紧挨官方复制按钮，不另起一条文字按钮行）；
 *   - `turn-error` 在官方错误条下方给出轻量胶囊按钮（左缩进 18px 对齐错误正文起点）；
 *   - 后端截断事件后调用客户端 `Session.resync()` 同步重建窗口。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { getCurrentSession } from '@/features/preview/right-panel-store'
import { forkIntoSideChat } from '@/features/preview/side-chat-actions'
import { callRpc, resyncSession } from './rpc-bridge'
import { RollbackModal } from './rollback-modal'

type OriginalComponent = React.ComponentType<any>

interface SlotEntryLike {
  options?: { key?: string; priority?: number }
  component?: OriginalComponent
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) =>
      block !== null && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? String((block as { text?: string }).text)
        : '',
    )
    .filter(Boolean)
    .join('\n')
}

function useSessionId(props: { sessionId?: string; useSession?: (selector: (s: any) => any) => any }): string | undefined {
  const fromSnapshot = props.useSession?.((s: any) => s?.sessionId ?? s?.id)
  return props.sessionId ?? (typeof fromSnapshot === 'string' ? fromSnapshot : undefined) ?? getCurrentSession()
}

async function afterMutation(sessionId: string): Promise<void> {
  await resyncSession(sessionId)
  window.setTimeout(() => {
    void resyncSession(sessionId)
  }, 600)
}

/** 查找官方 MessageIconActions 的 flex 容器（包含 class 后缀为 `_action` 的圆形按钮）。 */
function findOfficialActionsHost(wrap: HTMLElement): HTMLElement | null {
  const buttons = wrap.querySelectorAll('button[class$="_action"]')
  if (buttons.length === 0) return null
  let cur = buttons[0]!.parentElement
  while (cur !== null && cur !== wrap) {
    if (cur.tagName === 'DIV' && window.getComputedStyle(cur).display === 'flex') return cur
    cur = cur.parentElement
  }
  return null
}

export function UserMessageWithActions(props: Record<string, any>): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const Original = props.UserOriginal as OriginalComponent
  const node = props.node
  const sessionId = useSessionId(props)
  const seq = typeof node?.data?.seq === 'number' ? node.data.seq : typeof node?.seq === 'number' ? node.seq : undefined
  const text = textOfContent(node?.data?.content)

  const wrapRef = React.useRef<HTMLDivElement | null>(null)
  const [actionsHost, setActionsHost] = React.useState<HTMLElement | null>(null)
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(text)
  const [rollbackOpen, setRollbackOpen] = React.useState(false)
  const [sideBusy, setSideBusy] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')

  React.useLayoutEffect(() => {
    const wrap = wrapRef.current
    if (wrap === null) return undefined
    const sync = (): void => {
      const found = findOfficialActionsHost(wrap)
      setActionsHost((prev) => (prev === found ? prev : found))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(wrap, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])

  if (Original === undefined) return <></>

  const canMutate = sessionId !== undefined && seq !== undefined && !busy

  const actionButtons = (
    <>
      <P.Tooltip label={tUi('editAndResend')} side="bottom">
        <button
          type="button"
          className="wx-msg-action"
          aria-label={tUi('editAndResend')}
          disabled={!canMutate || text.trim().length === 0}
          onClick={(e) => {
            e.stopPropagation()
            setDraft(text)
            setError('')
            setEditing(true)
          }}
        >
          <P.IconEditOutline16 />
        </button>
      </P.Tooltip>
      <P.Tooltip label={tUi('rewindToHereConversationOnly')} side="bottom">
        <button
          type="button"
          className="wx-msg-action"
          aria-label={tUi('rewindToHere')}
          disabled={!canMutate}
          onClick={(e) => {
            e.stopPropagation()
            setError('')
            setRollbackOpen(true)
          }}
        >
          <P.IconRefreshOutline14 />
        </button>
      </P.Tooltip>
      <P.Tooltip label={tUi('forkIntoSideChatIn')} side="bottom">
        <button
          type="button"
          className="wx-msg-action"
          aria-label={tUi('continueInSideChat')}
          disabled={sessionId === undefined || seq === undefined || sideBusy}
          onClick={(e) => {
            e.stopPropagation()
            if (sessionId === undefined || seq === undefined) return
            setSideBusy(true)
            setError('')
            forkIntoSideChat(sessionId, seq, text)
              .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
              .finally(() => setSideBusy(false))
          }}
        >
          <P.IconNewChatOutline16 />
        </button>
      </P.Tooltip>
    </>
  )

  return (
    <div className="wx-user-msg-wrap" ref={wrapRef}>
      <Original {...props} />
      {actionsHost !== null ? (
        createPortal(actionButtons, actionsHost)
      ) : (
        <div className="wx-user-actions-fallback">{actionButtons}</div>
      )}
      {(error.length > 0 || busy) && (
        <div className="wx-user-actions-status" data-error={error.length > 0 || undefined}>
          {busy ? tUi('processing2') : error}
        </div>
      )}
      {rollbackOpen && sessionId !== undefined && seq !== undefined && (
        <RollbackModal sessionId={sessionId} seq={seq} exclusive onClose={() => setRollbackOpen(false)} />
      )}
      {editing && (
        <div className="wx-user-editor" onClick={(e) => e.stopPropagation()}>
          <textarea value={draft} rows={3} autoFocus onChange={(event) => setDraft(event.target.value)} />
          <div className="wx-user-editor__bar">
            <button type="button" className="wx-editor-btn" onClick={() => setEditing(false)}>
              {tUi('cancel')}</button>
            <button
              type="button"
              className="wx-editor-btn wx-editor-btn--primary"
              disabled={draft.trim().length === 0 || sessionId === undefined || seq === undefined || busy}
              onClick={() => {
                if (sessionId === undefined || seq === undefined) return
                setBusy(true)
                setError('')
                callRpc('session.editMessage', { sessionId, content: draft.trim(), seq })
                  .then(() => afterMutation(sessionId))
                  .then(() => setEditing(false))
                  .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
                  .finally(() => setBusy(false))
              }}
            >
              {tUi('saveAndSend')}</button>
          </div>
        </div>
      )}
    </div>
  )
}

export function TurnErrorWithActions(props: Record<string, any>): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const Original = props.TurnErrorOriginal as OriginalComponent
  const node = props.node
  const sessionId = useSessionId(props)
  const errorSeq = typeof node?.data?.seq === 'number' ? node.data.seq : typeof node?.seq === 'number' ? node.seq : undefined
  const [busy, setBusy] = React.useState('')
  const [error, setError] = React.useState('')

  if (Original === undefined) return <></>

  const run = (label: string, task: (sid: string) => Promise<unknown>): void => {
    if (sessionId === undefined || busy.length > 0) return
    setBusy(label)
    setError('')
    task(sessionId)
      .then(() => afterMutation(sessionId))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(''))
  }

  return (
    <div className="wx-turn-error-wrap">
      <Original {...props} />
      <div className="wx-turn-error-actions">
        <button
          type="button"
          className="wx-error-pill"
          disabled={sessionId === undefined || busy.length > 0}
          onClick={() => run('retry', (sid) => callRpc('session.regenerate', { sessionId: sid }))}
        >
          <P.IconRefreshOutline14 size={12} />
          {busy === 'retry' ? tUi('retrying') : tUi('retryTurn')}
        </button>
        <button
          type="button"
          className="wx-error-pill"
          disabled={sessionId === undefined || busy.length > 0}
          onClick={() =>
            run('rollback', async (sid) => {
              const listed = (await callRpc('session.checkpoints', { sessionId: sid })) as
                | { checkpoints?: Array<{ id: string; seq: number }> }
                | undefined
              const candidates = (listed?.checkpoints ?? [])
                .filter((cp) => typeof cp.seq === 'number' && (errorSeq === undefined || cp.seq < errorSeq))
                .sort((a, b) => b.seq - a.seq)
              if (candidates[0] !== undefined) {
                return callRpc('session.rollback', { sessionId: sid, checkpointId: candidates[0].id })
              }
              return callRpc('session.rollbackToMessage', {
                sessionId: sid,
                seq: typeof errorSeq === 'number' ? Math.max(0, errorSeq - 1) : 0,
              })
            })
          }
        >
          <P.IconBranchOutline16 size={12} />
          {busy === 'rollback' ? tUi('rollingBack') : tUi('rollBackToStartOf')}
        </button>
        {error.length > 0 && <span className="wx-turn-error-actions__error">{error}</span>}
      </div>
    </div>
  )
}

/** 挂到 `conversation.chat.node` 的 user / turn-error 座位（包装官方渲染器）。 */
export function registerMessageActions(ctx: Context): void {
  const slots = ctx.slots as unknown as {
    entries(key: string): SlotEntryLike[]
    register(options: Record<string, unknown>, component: React.ComponentType<any>): () => void
    inject(key: string, callback: () => (() => void) | undefined): () => void
  }

  slots.inject('conversation.chat.node', () => {
    const officialOf = (key: string): OriginalComponent | undefined =>
      slots
        .entries('conversation.chat.node')
        .find((entry) => entry.options?.key === key && (entry.options?.priority ?? 0) === 0)?.component

    const UserOriginal = officialOf('user')
    const TurnErrorOriginal = officialOf('turn-error')
    if (UserOriginal === undefined && TurnErrorOriginal === undefined) return undefined

    const shared: { UserOriginal?: OriginalComponent; TurnErrorOriginal?: OriginalComponent } = {}
    if (UserOriginal !== undefined) {
      shared.UserOriginal = UserOriginal
      slots.register(
        {
          name: 'conversation.chat.node',
          key: 'user',
          priority: -1,
          locale: 'conversation',
          children: {},
          inject: () => shared,
        },
        UserMessageWithActions as never,
      )
    }
    if (TurnErrorOriginal !== undefined) {
      shared.TurnErrorOriginal = TurnErrorOriginal
      slots.register(
        {
          name: 'conversation.chat.node',
          key: 'turn-error',
          priority: -1,
          locale: 'conversation',
          children: {},
          inject: () => shared,
        },
        TurnErrorWithActions as never,
      )
    }
    return undefined
  })
}
