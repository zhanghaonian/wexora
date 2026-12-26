/**
 * 模板库入口。
 *
 * 空会话（hero）：
 *   - 输入框右上角放三个分类图标（PPT / Word / Excel）；
 *   - 选中分类的模板网格铺在输入框下方，网格自己滚动，页面不出现滚动条。
 *
 * 已有消息（active）：
 *   - 输入框下方不显示模板库；
 *   - 工具行里的「模板」按钮打开弹层画廊。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { type TemplateCategory, type TemplateItem } from './templates'
import { TemplateGallery } from './template-gallery'
import './template-gallery.css'

export const inject = ['slots', 'connection'] as const

interface RpcCall {
  (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown>
}

interface ConnectionLike {
  rpc?: { call: RpcCall }
}

interface ZoneSession {
  sessionId?: string
  blank?: boolean
}

interface TemplateDockProps {
  session?: ZoneSession
  connection?: ConnectionLike
}

/** 把文本填进 composer 的 textarea；失败返回 false。 */
function setComposerDraft(text: string): boolean {
  if (typeof document === 'undefined') return false
  const textarea = document.querySelector<HTMLTextAreaElement>('[data-composer-card] textarea')
  if (textarea === null) return false
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  if (setter === undefined) return false
  setter.call(textarea, text)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
  textarea.focus()
  return true
}

/** 回退：直接把模板 prompt 作为用户消息发出去。 */
function sendPrompt(connection: ConnectionLike | undefined, sessionId: string | undefined, text: string): void {
  if (sessionId === undefined || connection?.rpc === undefined) return
  void Promise.resolve()
    .then(() =>
      connection.rpc!.call('/api', 'session.prompt', {
        sessionId,
        content: [{ type: 'text', text }],
      }),
    )
    .catch(() => undefined)
}

function applyTemplate(item: TemplateItem, session: ZoneSession | undefined, connection: ConnectionLike | undefined): void {
  const filled = setComposerDraft(item.prompt)
  if (!filled) sendPrompt(connection, session?.sessionId, item.prompt)
}

const CATEGORIES: ReadonlyArray<{ id: TemplateCategory; label: string; icon: React.ReactNode }> = [
  {
    id: 'ppt',
    label: 'powerpointTemplates',
    icon: (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.4" y="2.4" width="13.2" height="9.2" rx="1.6" fill="currentColor" opacity="0.10" />
        <rect x="1.4" y="2.4" width="13.2" height="9.2" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
        <rect x="1.4" y="2.4" width="13.2" height="2.4" rx="1.2" fill="#E8663C" opacity="0.85" />
        <path d="M4.2 13.6h7.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        <path d="M4.4 7.4h2.2M7.6 7.4h1.6M10.2 7.4h1.4" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" opacity="0.75" />
      </svg>
    ),
  },
  {
    id: 'word',
    label: 'wordTemplates',
    icon: (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M4 1.8h5.2L12.4 5v9.2H4z" fill="currentColor" opacity="0.08" />
        <path d="M4 1.8h5.2L12.4 5v9.2H4z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
        <path d="M9 1.8V5h3.4" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
        <path d="M9 1.8V5h3.4" fill="#3B7DD8" opacity="0.55" />
        <path d="M5.8 7.4h4.8M5.8 9.4h4.8M5.8 11.4h3.2" stroke="#3B7DD8" strokeWidth="1.1" strokeLinecap="round" opacity="0.8" />
      </svg>
    ),
  },
  {
    id: 'excel',
    label: 'excelTemplates',
    icon: (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.6" y="2.2" width="12.8" height="11.6" rx="1.6" fill="currentColor" opacity="0.08" />
        <rect x="1.6" y="2.2" width="12.8" height="11.6" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
        <rect x="1.6" y="2.2" width="12.8" height="2.8" rx="1.4" fill="#2E9B5B" opacity="0.8" />
        <path d="M1.6 7.6h12.8M1.6 10.2h12.8M6.2 5v8.8M10.2 5v8.8" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      </svg>
    ),
  },
]

function CategoryIcons({
  category,
  onChange,
}: {
  category: TemplateCategory
  onChange: (next: TemplateCategory) => void
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  return (
    <div className="wx-template-categories" role="tablist" aria-label={tUi('templateCategories')}>
      {CATEGORIES.map((entry) => (
        <button
          key={entry.id}
          type="button"
          role="tab"
          aria-selected={category === entry.id}
          aria-label={tUi(entry.label)}
          title={tUi(entry.label)}
          data-active={category === entry.id || undefined}
          className="wx-template-category"
          onClick={() => onChange(entry.id)}
        >
          {entry.icon}
        </button>
      ))}
    </div>
  )
}

/** 空会话：图标在输入框右上角，画廊在输入框下方。 */
export function TemplateDock({ session, connection }: TemplateDockProps): React.JSX.Element | null {
  // 只在空会话（hero）显示；已有消息时改用工具行的「模板」按钮 + 弹层。
  // E-11：所有 Hook 在条件 return 之前无条件执行。
  const [category, setCategory] = React.useState<TemplateCategory>('ppt')
  const [iconHost, setIconHost] = React.useState<HTMLElement | null>(null)
  const [galleryHost, setGalleryHost] = React.useState<HTMLElement | null>(null)

  React.useEffect(() => {
    if (session?.blank !== true) return undefined
    const card = document.querySelector<HTMLElement>('[data-composer-card]')
    const parent = card?.parentElement
    if (card === undefined || card === null || parent === undefined || parent === null) return undefined
    if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative'

    const icons = document.createElement('div')
    icons.className = 'wx-template-categories-host'
    // 放在卡片父容器（输入框外部）右上角，而不是卡片内部。
    parent.appendChild(icons)

    const gallery = document.createElement('div')
    gallery.className = 'wx-template-dock-host'
    parent.appendChild(gallery)

    const updateHeight = (): void => {
      const rect = card.getBoundingClientRect()
      const available = Math.max(180, window.innerHeight - rect.bottom - 28)
      gallery.style.setProperty('--wx-template-max', `${available}px`)
    }
    updateHeight()
    window.addEventListener('resize', updateHeight)

    setIconHost(icons)
    setGalleryHost(gallery)
    return () => {
      window.removeEventListener('resize', updateHeight)
      icons.remove()
      gallery.remove()
      setIconHost(null)
      setGalleryHost(null)
    }
  }, [session?.blank])

  if (session?.blank !== true || iconHost === null || galleryHost === null) return null
  return (
    <>
      {createPortal(<CategoryIcons category={category} onChange={setCategory} />, iconHost)}
      {createPortal(
        <TemplateGallery category={category} onUse={(item) => applyTemplate(item, session, connection)} />,
        galleryHost,
      )}
    </>
  )
}

/** 已有消息：composer 工具行里的「模板」按钮 + 弹层画廊。 */
export function TemplateButton({ session, connection }: TemplateDockProps): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const [open, setOpen] = React.useState(false)
  const [category, setCategory] = React.useState<TemplateCategory>('ppt')
  return (
    <>
      <button
        type="button"
        className="wx-template-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title={tUi('templatesPowerpointWordExcel')}
      >
        <P.IconChecklistOutline14 size={14} />
        <span>{tUi('template')}</span>
      </button>
      {open ? (
        <div className="wx-template-modal" role="dialog" aria-modal="true" aria-label={tUi('templates')}>
          <div className="wx-template-modal__backdrop" onClick={() => setOpen(false)} />
          <div className="wx-template-modal__dialog">
            <div className="wx-template-modal__header">
              <span className="wx-template-modal__title">{tUi('templates')}</span>
              <div className="wx-template-modal__tabs" role="tablist">
                {CATEGORIES.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="tab"
                    aria-selected={category === entry.id}
                    data-active={category === entry.id || undefined}
                    className="wx-template-modal__tab"
                    onClick={() => setCategory(entry.id)}
                  >
                    {entry.icon}
                    <span>{tUi(entry.label)}</span>
                  </button>
                ))}
              </div>
              <button type="button" className="wx-template-modal__close" onClick={() => setOpen(false)} aria-label={tUi('close')}>
                <P.IconCloseOutline16 size={16} />
              </button>
            </div>
            <div className="wx-template-modal__body">
              <TemplateGallery
                category={category}
                onUse={(item) => {
                  applyTemplate(item, session, connection)
                  setOpen(false)
                }}
              />
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}

export function apply(ctx: Context): void {
  const connection = ctx.get('connection') as ConnectionLike | undefined
  // 空会话：input.dock（图标 portal 到卡片右上角，画廊 portal 到卡片下方）。
  ctx.slots.inject('conversation.input.dock', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'wexora-template-dock',
        order: 30,
        inject: () => ({ connection }),
      },
      TemplateDock as never,
    ),
  )
  // 已有消息：输入框工具行的「模板」按钮。
  ctx.slots.inject('conversation.input.left', () =>
    ctx.slots.register(
      {
        name: 'conversation.input.left',
        id: 'wexora-template-button',
        order: -5,
        inject: () => ({ connection }),
      },
      TemplateButton as never,
    ),
  )
}
