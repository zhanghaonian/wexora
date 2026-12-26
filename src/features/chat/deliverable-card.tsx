/**
 * 对话里的「交付物」卡片。
 *
 * 挂在官方 `conversation.chat.turnTail` chain 子插槽（而不是抢占 `turn-tail` 座位）：
 * 官方 `TurnTailNodeView` 继续渲染助手回复的复制 / 用时 hover / 分支 fork /
 * `assistant-actions`（赞踩），交付物卡片作为本轮附加产出行显示在操作条上方。
 *
 * P1-5 缓存与刷新修复：
 *   - 通过 `useSyncExternalStore` 订阅产出缓存版本，重扫/失效后立即重读；
 *   - 监听当前会话 `running` 从 true → false（本轮结束）时按本会话精准
 *     `invalidateProduced(sessionId)` 并全量重扫，不再依赖 fold 内副作用或全局清缓存；
 *   - 单轮卡片只展示本轮产出，不再被后续轮次跨轮隐藏。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { getCurrentSession, openDeliverablesTab, openPreviewTab } from '@/features/preview/right-panel-store'
import { DeliverableFileCard, FileCardList } from '@/features/preview/FileCard'
import {
  ensureProduced,
  getProducedVersion,
  invalidateProduced,
  producedForTurn,
  subscribeProduced,
} from '@/features/preview/produced'
import { openExternally } from '@/features/preview/store'
import { TurnChangesCard } from './turn-changes-card'

export const inject = ['slots'] as const

interface DeliverableTailProps {
  /** 官方 owner 传入的 Turn 对象（含 `.turn` 编号）或轮次号。 */
  turn?: number | { turn?: number }
  sessionId?: string
  openFile?: (path: string) => void
  useSession?: (selector: (snapshot: any) => any) => any
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] ?? path
}

const noopSessionSelector = <T,>(_selector: (snapshot: any) => T): T | undefined => undefined

export function DeliverableCard(props: DeliverableTailProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  const { turn: rawTurn, sessionId, openFile, useSession } = props
  const turn = typeof rawTurn === 'number' ? rawTurn : typeof rawTurn?.turn === 'number' ? rawTurn.turn : undefined
  const activeSessionId = sessionId ?? getCurrentSession()
  const version = React.useSyncExternalStore(subscribeProduced, getProducedVersion)
  const useSessionHook = useSession ?? noopSessionSelector
  const running = useSessionHook((snapshot: any) => Boolean(snapshot?.running))

  const [paths, setPaths] = React.useState<string[] | null>(() =>
    turn !== undefined && activeSessionId !== undefined ? producedForTurn(activeSessionId, turn) : null,
  )
  const prevRunningRef = React.useRef<boolean>(running)

  // 本轮结束（true → false）精准失效当前会话缓存。
  React.useEffect(() => {
    const prev = prevRunningRef.current
    prevRunningRef.current = running
    if (prev && !running && activeSessionId !== undefined) {
      invalidateProduced(activeSessionId)
    }
  }, [running, activeSessionId])

  React.useEffect(() => {
    if (turn === undefined || activeSessionId === undefined) {
      setPaths(null)
      return undefined
    }
    const cached = producedForTurn(activeSessionId, turn)
    if (cached !== null) {
      setPaths(cached)
      return undefined
    }
    let alive = true
    void ensureProduced(activeSessionId).then(() => {
      if (alive) setPaths(producedForTurn(activeSessionId, turn) ?? [])
    })
    return () => {
      alive = false
    }
  }, [activeSessionId, turn, version])

  if (paths === null || paths.length === 0) {
    return <TurnChangesCard turn={rawTurn} sessionId={activeSessionId} useSession={useSession} />
  }

  // 对话里最多铺 6 张卡，避免长任务把聊天流顶成长列表；
  // 其余文件在「查看全部」的右侧交付物页里。
  const MAX_CHAT_CARDS = 6
  const visible = paths.slice(0, MAX_CHAT_CARDS)

  return (
    <>
      <TurnChangesCard turn={rawTurn} sessionId={activeSessionId} useSession={useSession} />
      <div className="wx-deliverables" data-count={paths.length}>
      <div className="wx-deliverables__head">
        <span className="wx-deliverables__icon" aria-hidden="true">
          <P.IconChecklistOutline14 size={14} />
        </span>
        <span className="wx-deliverables__title">{tUi('finalDeliverables')}</span>
        <span className="wx-deliverables__count">{paths.length} {tUi('files')}</span>
        <button
          type="button"
          className="wx-deliverables__more"
          onClick={() => openDeliverablesTab(activeSessionId)}
        >
          {tUi('viewAll')}</button>
      </div>
      <FileCardList>
        {visible.map((path) => (
          <DeliverableFileCard
            key={path}
            path={path}
            sessionId={activeSessionId}
            onClick={() =>
              openFile !== undefined ? openFile(path) : openPreviewTab(path, activeSessionId, fileName(path))
            }
            onOpenExternal={() => void openExternally(path)}
          />
        ))}
      </FileCardList>
      </div>
    </>
  )
}

export function apply(ctx: Context): void {
  ctx.slots.inject('conversation.chat.turnTail', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.turnTail',
        select: () => ({}),
      },
      DeliverableCard as never,
    ),
  )
}
