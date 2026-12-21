/**
 * 对话尾的「产出文件」行。
 *
 * 官方 `ui-deliverables` 的 `ProducedFiles` 依赖宿主 Turn data 里的
 * `deliverables`；Wexora 后端没有该字段，这里用 `produced.ts` 扫历史得到
 * 本轮写/改过的文件，渲染成可点击的 chip（点击 → 预览器）。
 */

import React, { useEffect, useState } from 'react'
import { ensureProduced, producedForTurn } from './produced'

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

function baseName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

export function ProducedFilesRow({ sessionId, turn, openFile }: ProducedFilesRowProps): React.JSX.Element | null {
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
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        flexWrap: 'wrap',
        padding: '4px 0',
        font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
        color: 'var(--wx-label-tertiary)',
      }}
      data-wexora-produced=""
    >
      <span style={{ flex: 'none' }}>产出文件</span>
      {paths.map((path) => (
        <button
          key={path}
          type="button"
          onClick={() => openFile(path)}
          title={path}
          style={{
            maxWidth: 180,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid var(--wx-border-l1)',
            background: 'var(--wx-bg-layer-1)',
            color: 'var(--wx-label-secondary)',
            font: 'inherit',
            cursor: 'default',
          }}
        >
          {baseName(path)}
        </button>
      ))}
    </div>
  )
}
