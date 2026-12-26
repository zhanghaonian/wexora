/**
 * 截图批注涂鸦画布（画笔 / 箭头 / 方框）与带涂鸦 PNG 导出。
 * 笔迹由父组件持有，导出时按原图像素合成，保证模型拿到高清标记图。
 */
import { useEffect, useRef, useState } from 'react'
import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import {
  DEFAULT_DRAW_COLOR,
  DRAW_COLORS,
  normalizeDrawStrokes,
  renderStrokesToContext,
  type DrawPoint,
  type DrawStroke,
  type DrawTool,
} from './region-draw'

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('截图图片解码失败'))
    img.src = src
  })
}

/** 把原图与涂鸦矢量笔迹合成为 PNG DataURL（无涂鸦时直接返回原图避免重编码）。 */
export async function exportAnnotatedDataUrl(
  dataUrl: string,
  strokes: readonly DrawStroke[],
): Promise<string> {
  const clean = normalizeDrawStrokes(strokes)
  if (clean.length === 0) return dataUrl
  const img = await loadImage(dataUrl)
  const width = img.naturalWidth || img.width
  const height = img.naturalHeight || img.height
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx === null) return dataUrl
  ctx.drawImage(img, 0, 0, width, height)
  renderStrokesToContext(ctx, clean, width, height)
  return canvas.toDataURL('image/png')
}

export interface RegionAnnotatorProps {
  dataUrl: string
  strokes: DrawStroke[]
  onChange: (next: DrawStroke[]) => void
}

const TOOL_OPTIONS: Array<{ value: DrawTool; key: string }> = [
  { value: 'pen', key: 'drawPenTool' },
  { value: 'arrow', key: 'drawArrowTool' },
  { value: 'rect', key: 'drawRectTool' },
]

export function RegionAnnotator({ dataUrl, strokes, onChange }: RegionAnnotatorProps): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  const [tool, setTool] = useState<DrawTool>('arrow')
  const [color, setColor] = useState<string>(DEFAULT_DRAW_COLOR)
  const [draft, setDraft] = useState<DrawStroke | null>(null)
  const draftRef = useRef<DrawStroke | null>(null)
  const startRef = useRef<DrawPoint | null>(null)
  const updateDraft = (next: DrawStroke | null): void => {
    draftRef.current = next
    setDraft(next)
  }

  useEffect(() => {
    let alive = true
    setImg(null)
    loadImage(dataUrl).then((loaded) => {
      if (alive) setImg(loaded)
    }).catch(() => {
      if (alive) setImg(null)
    })
    return () => {
      alive = false
    }
  }, [dataUrl])

  // 每次笔迹或草稿变化重绘整张画布（截图底图 + 矢量涂鸦）
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null || img === null) return
    const ctx = canvas.getContext('2d')
    if (ctx === null) return
    const w = canvas.width
    const h = canvas.height
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(img, 0, 0, w, h)
    renderStrokesToContext(ctx, draft !== null ? [...strokes, draft] : strokes, w, h)
  }, [img, strokes, draft])

  const pointOf = (e: React.PointerEvent<HTMLCanvasElement>): DrawPoint => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0
    const y = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* ignore */
    }
    const p = pointOf(e)
    startRef.current = p
    updateDraft({ tool, color, points: tool === 'pen' ? [p] : [p, p] })
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const start = startRef.current
    const prev = draftRef.current
    if (start === null || prev === null) return
    const p = pointOf(e)
    if (prev.tool !== 'pen') {
      updateDraft({ ...prev, points: [start, p] })
      return
    }
    const last = prev.points[prev.points.length - 1] ?? start
    if (Math.hypot(p.x - last.x, p.y - last.y) < 0.003) return
    updateDraft({ ...prev, points: [...prev.points, p] })
  }

  const finishStroke = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const start = startRef.current
    const prev = draftRef.current
    if (start === null || prev === null) return
    const p = pointOf(e)
    startRef.current = null
    updateDraft(null)
    const finalStroke: DrawStroke =
      prev.tool === 'pen' ? { ...prev, points: [...prev.points, p] } : { ...prev, points: [start, p] }
    onChange(normalizeDrawStrokes([...strokes, finalStroke]))
  }

  return (
    <div className="wxrp-drawEditor" data-wexora-region-annotator="">
      <div className="wxrp-drawToolbar" onPointerDown={(e) => e.preventDefault()}>
        <div className="wxrp-drawToolGroup">
          {TOOL_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className="wxrp-drawToolBtn"
              data-active={tool === opt.value || undefined}
              data-draw-tool={opt.value}
              onClick={() => setTool(opt.value)}
            >
              {opt.value === 'pen' && (
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2.5 13.5l2.5-.5L13.5 4.5a1.4 1.4 0 0 0-2-2L3 11l-.5 2.5z" />
                </svg>
              )}
              {opt.value === 'arrow' && (
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 13L13 3M7 3h6v6" />
                </svg>
              )}
              {opt.value === 'rect' && (
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" />
                </svg>
              )}
              {tUi(opt.key)}
            </button>
          ))}
        </div>
        <div className="wxrp-drawColorGroup">
          {DRAW_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className="wxrp-drawColorDot"
              data-active={color === c || undefined}
              style={{ background: c }}
              title={tUi('drawColorLabel')}
              aria-label={`${tUi('drawColorLabel')} ${c}`}
              data-draw-color={c}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="wxrp-drawToolBtn"
          data-draw-action="undo"
          disabled={strokes.length === 0}
          onClick={() => onChange(strokes.slice(0, -1))}
        >
          {tUi('drawUndo')}
        </button>
        <button
          type="button"
          className="wxrp-drawToolBtn"
          data-draw-action="clear"
          disabled={strokes.length === 0}
          onClick={() => onChange([])}
        >
          {tUi('drawClear')}
        </button>
      </div>
      <div className="wxrp-drawCanvasBox">
        {img !== null && (
          <canvas
            ref={canvasRef}
            className="wxrp-drawCanvas"
            width={img.naturalWidth || img.width}
            height={img.naturalHeight || img.height}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
          />
        )}
      </div>
      <div className="wxrp-annotModal__shothint">{tUi('drawToolbarHint')}</div>
    </div>
  )
}
