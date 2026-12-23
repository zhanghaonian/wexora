/**
 * 模板画廊：只渲染当前分类的模板卡片网格。
 *
 * 分类切换由输入框右上角的三个图标负责（见 template-dock.tsx），
 * 这里不再渲染标题 / tab，尽量把空间留给模板本身。
 */

import React from 'react'
import { TEMPLATES, type TemplateCategory, type TemplateItem } from './templates'
import { TemplatePreviewModal, TemplateThumbnail } from './template-preview'
import './template-gallery.css'
import './template-preview.css'

export interface TemplateGalleryProps {
  category: TemplateCategory
  onUse: (item: TemplateItem) => void
}

export function TemplateGallery({ category, onUse }: TemplateGalleryProps): React.JSX.Element {
  const [preview, setPreview] = React.useState<TemplateItem | null>(null)
  const [picked, setPicked] = React.useState<string | null>(null)

  const items = React.useMemo(
    () => TEMPLATES.filter((item) => item.category === category),
    [category],
  )

  const useTemplate = (item: TemplateItem): void => {
    onUse(item)
    setPicked(item.id)
    setPreview(null)
    window.setTimeout(() => setPicked((current) => (current === item.id ? null : current)), 1400)
  }

  return (
    <div className="wx-template-gallery">
      <div className="wx-template-gallery__grid">
        {items.map((item) => (
          <div
            key={item.id}
            className="wx-template-gallery__card"
            data-picked={picked === item.id || undefined}
          >
            <button
              type="button"
              className="wx-template-gallery__thumbBtn"
              onClick={() => setPreview(item)}
              title={`预览 ${item.name}`}
            >
              <TemplateThumbnail item={item} />
            </button>
            <div className="wx-template-gallery__meta">
              <div className="wx-template-gallery__name">
                {item.name}
                {picked === item.id ? <span className="wx-template-gallery__ok">已填入</span> : null}
              </div>
              <div className="wx-template-gallery__desc">{item.description}</div>
              <div className="wx-template-gallery__tags">
                {item.tags.map((tag) => (
                  <span key={tag} className="wx-template-gallery__tag">
                    {tag}
                  </span>
                ))}
              </div>
            </div>
            <div className="wx-template-gallery__actions">
              <button type="button" className="wx-template-gallery__preview" onClick={() => setPreview(item)}>
                预览
              </button>
              <button type="button" className="wx-template-gallery__use" onClick={() => useTemplate(item)}>
                使用
              </button>
            </div>
          </div>
        ))}
      </div>

      {preview !== null ? (
        <TemplatePreviewModal item={preview} onClose={() => setPreview(null)} onUse={useTemplate} />
      ) : null}
    </div>
  )
}
