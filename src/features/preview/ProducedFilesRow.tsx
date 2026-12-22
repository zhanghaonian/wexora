/**
 * 对话尾的「产出文件」行。
 *
 * 官方 `ui-deliverables` 的 `ProducedFiles` 依赖宿主 Turn data 里的
 * `deliverables`；Wexora 后端没有该字段，这里用 `produced.ts` 扫历史得到
 * 本轮写/改过的文件，渲染成可点击的交付物卡片（点击 → 预览器）。
 *
 * 卡片形态与模型输出流里的交付物工具卡片（`DeliverableToolView`）一致：
 * 类型图标（图片带缩略图）+ 文件名 + 大小；整卡可点，点击打开右侧预览面板。
 */

import React, { useEffect, useState } from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { ensureProduced, producedForTurn } from './produced'
import { callPreviewRpc } from './rpc'
import { openExternally } from './store'
import { KIND_LABELS, KindIcon, baseName, formatSize, kindOf } from './deliverable-meta'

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
      <span className="wx-deliverables__label">产出文件</span>
      <div className="wx-deliverables__list">
        {paths.map((path) => (
          <DeliverableCard key={path} path={path} sessionId={sessionId} openFile={openFile} />
        ))}
      </div>
    </div>
  )
}

/** 一张产出文件卡片：类型图标（图片带缩略图）+ 文件名 + 大小。 */
function DeliverableCard({
  path,
  sessionId,
  openFile,
}: {
  path: string
  sessionId?: string
  openFile: (path: string) => void
}): React.JSX.Element {
  const kind = kindOf(path)
  return (
    <div className="wx-deliverable-card" data-kind={kind}>
      <button type="button" className="wx-deliverable-card__main" title={path} onClick={() => openFile(path)}>
        <span className="wx-deliverable-card__thumb" aria-hidden="true">
          {kind === 'image' ? <DeliverableThumb path={path} sessionId={sessionId} /> : <KindIcon kind={kind} size={16} />}
        </span>
        <span className="wx-deliverable-card__name">{baseName(path)}</span>
        <DeliverableSize path={path} sessionId={sessionId} />
      </button>
      <button
        type="button"
        className="wx-deliverable-card__open"
        title="在应用中打开"
        onClick={() => void openExternally(path)}
      >
        <P.IconRightUpOutline14 size={12} />
      </button>
    </div>
  )
}

/** 文件大小（经 `workspaceFiles.stat` 读；失败时不显示）。 */
function DeliverableSize({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element | null {
  const [size, setSize] = useState<number | null>(null)

  useEffect(() => {
    let alive = true
    void callPreviewRpc<{ size: number }>('workspaceFiles.stat', { path, sessionId })
      .then((value) => {
        if (alive && typeof value?.size === 'number') setSize(value.size)
      })
      .catch(() => {
        /* 读不到大小就不显示 */
      })
    return () => {
      alive = false
    }
  }, [path, sessionId])

  if (size === null) return null
  const text = formatSize(size)
  if (text === '') return null
  return <span className="wx-deliverable-card__size">{text}</span>
}

/** 图片交付物的缩略图：经预览器 RPC 读字节，失败时回退到通用图标。 */
function DeliverableThumb({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    let objectUrl: string | null = null
    void callPreviewRpc<{ base64: string; mime: string }>('workspaceFiles.readBytes', { path, sessionId })
      .then((value) => {
        if (!alive) return
        const binary = atob(value.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: value.mime || 'image/png' }))
        setUrl(objectUrl)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [path, sessionId])

  if (failed || url === null) return <KindIcon kind="image" size={16} />
  return <img className="wx-deliverable-card__thumbImg" src={url} alt="" />
}
