/**
 * 对话里的「交付物」卡片。
 *
 * 挂在 turn-tail 座位：回合结束后，从**工具实际写出的文件**（见
 * `produced.ts`）渲染 Ant Design X FileCard 形态的卡片；点击用右侧预览
 * 面板打开（Word / Excel / PPT / 图片 / PDF / 文本 / 音视频都支持）。
 *
 * 不再从结论正文里正则抠路径：结论常提到「之前工作区里那份 xxx.pptx
 * 跟本次无关，我没有动它」，按正文抠会把没生成的文件也算成交付物，
 * 与工具实际产出对不上。
 */

import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { getCurrentSession, openDeliverablesTab, openPreviewTab } from '@/features/preview/right-panel-store'
import { DeliverableFileCard, FileCardList } from '@/features/preview/FileCard'
import { ensureProduced, producedForTurn } from '@/features/preview/produced'
import { openExternally } from '@/features/preview/store'

export const inject = ['slots'] as const

interface ChatNode {
  key: string
  kind: string
  data: any
  location?: any
}

interface NodeRendererProps {
  node: ChatNode
  sessionId?: string
  t: (key: string, params?: Record<string, unknown>) => string
}

function fileName(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] ?? path
}

export function DeliverableCard({ node, sessionId }: NodeRendererProps): React.JSX.Element | null {
  const turn = typeof node.data?.turn === 'number' ? node.data.turn : undefined
  const activeSessionId = sessionId ?? getCurrentSession()
  const [paths, setPaths] = React.useState<string[] | null>(() =>
    turn !== undefined && activeSessionId !== undefined ? producedForTurn(activeSessionId, turn) : null,
  )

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
  }, [activeSessionId, turn])

  if (paths === null || paths.length === 0) return null

  // 对话里最多铺 6 张卡，避免长任务把聊天流顶成长列表；
  // 其余文件在「查看全部」的右侧交付物页里。
  const MAX_CHAT_CARDS = 6
  const visible = paths.slice(0, MAX_CHAT_CARDS)

  return (
    <div className="wx-deliverables" data-count={paths.length}>
      <div className="wx-deliverables__head">
        <span className="wx-deliverables__icon" aria-hidden="true">
          <P.IconChecklistOutline14 size={14} />
        </span>
        <span className="wx-deliverables__title">最终交付物</span>
        <span className="wx-deliverables__count">{paths.length} 个文件</span>
        <button
          type="button"
          className="wx-deliverables__more"
          onClick={() => openDeliverablesTab(activeSessionId)}
        >
          查看全部
        </button>
      </div>
      <FileCardList>
        {visible.map((path) => (
          <DeliverableFileCard
            key={path}
            path={path}
            sessionId={activeSessionId}
            onClick={() => openPreviewTab(path, activeSessionId, fileName(path))}
            onOpenExternal={() => void openExternally(path)}
          />
        ))}
      </FileCardList>
    </div>
  )
}

export function apply(ctx: Context): void {
  ctx.slots.inject('conversation.chat.node', () =>
    ctx.slots.register(
      {
        name: 'conversation.chat.node',
        key: 'turn-tail',
        priority: -1,
        locale: 'conversation',
      },
      DeliverableCard as never,
    ),
  )
}