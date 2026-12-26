/**
 * 对话尾的「产出文件」行。
 *
 * 官方 `ui-deliverables` 的 `ProducedFiles` 依赖宿主 Turn data 里的
 * `deliverables`；Wexora 后端没有该字段，这里用 `produced.ts` 扫历史得到
 * 本轮写/改过的文件，渲染成 Ant Design X FileCard 形态的交付物卡片
 * （点击 → 预览器）。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React, { useEffect, useState } from 'react'
import { ensureProduced, producedForTurn } from './produced'
import { DeliverableFileCard, FileCardList } from './FileCard'
import { openExternally } from './store'

export interface ProducedFilesRowProps {
  sessionId: string
  /** 运行时 Turn 草稿（`{ turn, firstSeq, steps }`）或轮次号。 */
  turn: number | { turn?: number }
  openFile: (path: string) => void
}

function turnNumberOf(turn: ProducedFilesRowProps['turn']): number {
  if (typeof turn === 'number') return turn
  return typeof turn?.turn === 'number' ? turn.turn : 0
}

export function ProducedFilesRow({ sessionId, turn, openFile }: ProducedFilesRowProps): React.JSX.Element | null {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const turnNumber = turnNumberOf(turn)
  const [paths, setPaths] = useState<string[] | null>(() => producedForTurn(sessionId, turnNumber))

  useEffect(() => {
    let alive = true
    const cached = producedForTurn(sessionId, turnNumber)
    if (cached !== null) {
      setPaths(cached)
      return
    }
    void ensureProduced(sessionId).then(() => {
      if (alive) setPaths(producedForTurn(sessionId, turnNumber) ?? [])
    })
    return () => {
      alive = false
    }
  }, [sessionId, turnNumber])

  if (paths === null || paths.length === 0) return null

  return (
    <div className="wx-deliverables" data-wexora-produced="">
      <span className="wx-deliverables__label">{tUi('outputFiles')}</span>
      <FileCardList>
        {paths.map((path) => (
          <DeliverableFileCard
            key={path}
            path={path}
            sessionId={sessionId}
            onClick={() => openFile(path)}
            onOpenExternal={() => void openExternally(path)}
          />
        ))}
      </FileCardList>
    </div>
  )
}