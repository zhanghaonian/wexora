/**
 * 模板预览：卡片缩略图 + 点击「预览」后的大图弹层。
 *
 * PPT 用主题配色画 16:9 幻灯片缩略图（封面 / 内容 / 时间线三张）；
 * Word 画一页文档（章节标题 + 占位段落）；Excel 画一张表（表头 + 示例行）。
 * 全部用 DOM/CSS 绘制，不依赖图片资源，主题色与服务端 pptx.ts 保持一致。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { PPT_THEME_COLORS, type TemplateItem } from './templates'

function pptTheme(item: TemplateItem) {
  const id = item.preview.theme ?? 'dark-tech'
  return PPT_THEME_COLORS[id] ?? PPT_THEME_COLORS['dark-tech']!
}

function pptBackground(theme: ReturnType<typeof pptTheme>): string {
  return theme.bg2 === undefined
    ? theme.bg
    : `linear-gradient(135deg, ${theme.bg} 0%, ${theme.bg2} 100%)`
}

/** PPT 单页缩略图。 */
function PptSlide({ item, variant }: { item: TemplateItem; variant: 'cover' | 'content' | 'timeline' }) {
  const tUi = useT(WEXORA_CHAT_NS);
  const theme = pptTheme(item)
  const title = variant === 'cover' ? item.name : variant === 'content' ? tUi('coreContent') : tUi('keyFlow')
  return (
    <div
      className="wx-template-slide"
      style={{ background: pptBackground(theme), color: theme.text }}
    >
      <div className="wx-template-slide__accent" style={{ background: theme.accent }} />
      {variant === 'cover' ? (
        <>
          <div className="wx-template-slide__coverTitle" style={{ color: theme.text }}>
            {item.name}
          </div>
          <div className="wx-template-slide__coverSub" style={{ color: theme.accent }}>
            {item.description}
          </div>
          <div className="wx-template-slide__rule" style={{ background: theme.accent }} />
        </>
      ) : (
        <>
          <div className="wx-template-slide__title" style={{ color: theme.text }}>
            {title}
          </div>
          {variant === 'content' ? (
            <div className="wx-template-slide__bullets">
              {[0, 1, 2].map((index) => (
                <div key={index} className="wx-template-slide__bullet" style={{ color: theme.text }}>
                  <span className="wx-template-slide__dot" style={{ background: theme.accent }} />
                  <span className="wx-template-slide__line" style={{ background: theme.muted }} />
                </div>
              ))}
            </div>
          ) : (
            <div className="wx-template-slide__timeline">
              {[0, 1, 2, 3].map((index) => (
                <div key={index} className="wx-template-slide__timelineItem">
                  <span
                    className="wx-template-slide__timelineDot"
                    style={{ background: index === 0 ? theme.accent : theme.accent2 }}
                  />
                  <span className="wx-template-slide__timelineLine" style={{ background: theme.muted }} />
                </div>
              ))}
            </div>
          )}
        </>
      )}
      <div className="wx-template-slide__footer" style={{ color: theme.muted }}>
        WEXORA
      </div>
    </div>
  )
}

/** Word 文档缩略图。 */
function WordPage({ item, large }: { item: TemplateItem; large?: boolean }) {
  const tUi = useT(WEXORA_CHAT_NS);
  const sections = item.preview.sections ?? []
  return (
    <div className="wx-template-doc" data-large={large || undefined}>
      <div className="wx-template-doc__title">{item.name}</div>
      <div className="wx-template-doc__meta">{tUi('wexoraDocument')}</div>
      {sections.slice(0, large ? 6 : 4).map((section, index) => (
        <div key={section} className="wx-template-doc__section">
          <div className="wx-template-doc__heading">
            {index + 1}. {section}
          </div>
          <div className="wx-template-doc__line" />
          <div className="wx-template-doc__line" />
          {large ? <div className="wx-template-doc__line" /> : null}
        </div>
      ))}
    </div>
  )
}

/** Excel 表格缩略图。 */
function ExcelTable({ item, large }: { item: TemplateItem; large?: boolean }) {
  const columns = item.preview.columns ?? []
  const rows = large ? 5 : 3
  return (
    <div className="wx-template-sheet" data-large={large || undefined}>
      <div className="wx-template-sheet__title">{item.name}</div>
      <div className="wx-template-sheet__grid" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
        {columns.map((column) => (
          <div key={column} className="wx-template-sheet__head">
            {column}
          </div>
        ))}
        {Array.from({ length: rows }, (_, rowIndex) =>
          columns.map((column, columnIndex) => (
            <div key={`${rowIndex}-${column}`} className="wx-template-sheet__cell">
              {columnIndex === 0 ? `${rowIndex + 1}` : columnIndex === 1 ? `示例 ${rowIndex + 1}` : `${(rowIndex + 1) * (columnIndex + 1) * 12}.00`}
            </div>
          )),
        )}
      </div>
    </div>
  )
}

/** 卡片缩略图。 */
export function TemplateThumbnail({ item }: { item: TemplateItem }): React.JSX.Element {
  if (item.category === 'ppt') {
    return (
      <div className="wx-template-thumb wx-template-thumb--ppt">
        <PptSlide item={item} variant="cover" />
      </div>
    )
  }
  if (item.category === 'word') {
    return (
      <div className="wx-template-thumb wx-template-thumb--word">
        <WordPage item={item} />
      </div>
    )
  }
  return (
    <div className="wx-template-thumb wx-template-thumb--excel">
      <ExcelTable item={item} />
    </div>
  )
}

/** 大图预览弹层。 */
export function TemplatePreviewModal({
  item,
  onClose,
  onUse,
}: {
  item: TemplateItem
  onClose: () => void
  onUse: (item: TemplateItem) => void
}): React.JSX.Element | null {
  const tUi = useT(WEXORA_CHAT_NS);
  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="wx-template-preview" role="dialog" aria-modal="true" aria-label={tUi('p0Preview', { p0: (item.name) })}>
      <div className="wx-template-preview__backdrop" onClick={onClose} />
      <div className="wx-template-preview__dialog">
        <div className="wx-template-preview__header">
          <div className="wx-template-preview__heading">
            <div className="wx-template-preview__name">{item.name}</div>
            <div className="wx-template-preview__desc">{item.description}</div>
          </div>
          <button type="button" className="wx-template-preview__close" onClick={onClose} aria-label={tUi('closePreview')}>
            <P.IconCloseOutline16 size={16} />
          </button>
        </div>

        <div className="wx-template-preview__body">
          {item.category === 'ppt' ? (
            <div className="wx-template-preview__slides">
              <PptSlide item={item} variant="cover" />
              <PptSlide item={item} variant="content" />
              <PptSlide item={item} variant="timeline" />
            </div>
          ) : item.category === 'word' ? (
            <div className="wx-template-preview__docWrap">
              <WordPage item={item} large />
            </div>
          ) : (
            <div className="wx-template-preview__sheetWrap">
              <ExcelTable item={item} large />
            </div>
          )}
        </div>

        <div className="wx-template-preview__footer">
          <span className="wx-template-preview__hint">{tUi('previewShowsLayoutOnlyActual')}</span>
          <button type="button" className="wx-template-preview__use" onClick={() => onUse(item)}>
            {tUi('useThisTemplate')}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
