/**
 * 插件 / 插件市场两个页面共享的小组件：开关、图标方块、标签、按钮、
 * 空态 / 加载态、弹层。
 *
 * 全部用 inline style + 一小段 CSS（hover / 状态），颜色走 `--wx-*`（桥接框架），
 * 不引入额外依赖，保证在设置分区与整片页面里观感一致。
 *
 * 安全：市场目录是远端 JSON，图标 / 截图 / 详情页地址都可能是任意字符串。
 * 这里统一用 `safeResourceUrl` / `safeLinkUrl` 过滤，只放行 http(s)
 * （图片额外允许 `data:image/*`），避免 `javascript:` 之类的伪协议被当成
 * 链接或资源执行。
 */

import React from 'react'
import { createPortal } from 'react-dom'

const COMPONENTS_CSS = `
.wx-switch{box-sizing:border-box;flex:none;width:40px;height:24px;padding:2px;border:0;border-radius:999px;background:var(--wx-bg-layer-1);cursor:pointer;transition:background .16s var(--wx-ease-in-out);display:inline-flex;align-items:center}
.wx-switch[data-on="true"]{background:var(--wx-success);justify-content:flex-end}
.wx-switch:disabled{opacity:.4;cursor:default}
.wx-switch-dot{width:20px;height:20px;border-radius:999px;background:var(--wx-label-primary-foreground);box-shadow:var(--wx-shadow-lv1,0 1px 2px rgba(0,0,0,.2))}
.wx-icon-fallback{display:inline-flex;align-items:center;justify-content:center;overflow:hidden;flex:none}
.wx-tag{display:inline-flex;align-items:center;border-radius:5px;padding:1px 6px;font-size:11px;line-height:16px;white-space:nowrap;border:1px solid var(--wx-border-l3);color:var(--wx-label-secondary);background:0 0}
.wx-tag-beta{color:var(--wx-state-business-primary);border-color:transparent;background:color-mix(in srgb, var(--wx-state-business-primary) 12%, transparent)}
.wx-tag-success{color:var(--wx-success);border-color:transparent;background:color-mix(in srgb, var(--wx-success) 12%, transparent)}
.wx-tag-warn{color:var(--wx-warn);border-color:transparent;background:color-mix(in srgb, var(--wx-warn) 14%, transparent)}
.wx-tag-error{color:var(--wx-error);border-color:transparent;background:color-mix(in srgb, var(--wx-error) 12%, transparent)}
.wx-tag-info{color:var(--wx-state-business-primary);border-color:transparent;background:color-mix(in srgb, var(--wx-state-business-primary) 10%, transparent)}
.wx-modal-mask{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--wx-bg-mask-3)}
.wx-modal-card{box-sizing:border-box;width:100%;max-width:600px;max-height:calc(100vh - 64px);display:flex;flex-direction:column;border:1px solid var(--wx-border-l2);border-radius:16px;background:var(--wx-bg-layer-3);box-shadow:var(--wx-shadow-lv3,0 18px 48px rgba(0,0,0,.3));overflow:hidden}
.wx-modal-body{padding:16px 18px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.wx-modal-head{display:flex;align-items:center;gap:8px;padding:14px 18px 0}
.wx-modal-title{margin:0;font-size:16px;font-weight:600;line-height:24px;color:var(--wx-label-primary)}
.wx-modal-close{margin-left:auto;flex:none}
.wx-button{box-sizing:border-box;height:30px;padding:0 12px;border:1px solid var(--wx-border-l2);background:0 0;color:var(--wx-label-primary);border-radius:8px;font-size:13px;line-height:20px;font-family:inherit;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:6px}
.wx-button:hover:not(:disabled){background:var(--wx-interactive-bg-hover)}
.wx-button:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:2px}
.wx-button:disabled{opacity:.4;cursor:default}
.wx-button-primary{border-color:var(--wx-button-primary-fill);background:var(--wx-button-primary-fill);color:var(--wx-label-primary-foreground)}
.wx-button-primary:hover:not(:disabled){background:var(--wx-button-primary-fill);filter:brightness(1.04)}
.wx-spinner{width:14px;height:14px;flex:none;border-radius:999px;border:2px solid color-mix(in srgb, currentColor 24%, transparent);border-top-color:currentColor;animation:wx-spin .7s linear infinite}
@keyframes wx-spin{to{transform:rotate(360deg)}}
.wx-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:32px 16px;text-align:center;color:var(--wx-label-tertiary)}
.wx-empty-icon{font-size:22px;line-height:28px;opacity:.8}
.wx-empty-title{margin:0;font-size:13px;font-weight:500;line-height:20px;color:var(--wx-label-secondary)}
.wx-empty-desc{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-tertiary);max-width:420px}
.wx-empty-action{margin-top:6px}
.wx-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
`

let cssInstalled = false

function ensureCss(): void {
  if (cssInstalled) return
  cssInstalled = true
  const style = document.createElement('style')
  style.setAttribute('data-wexora-plugins-components', '')
  style.textContent = COMPONENTS_CSS
  ;(document.head || document.documentElement).appendChild(style)
}

/** 只放行 http(s) 链接；其余（`javascript:` / `data:` / 相对路径）返回 null。 */
export function safeLinkUrl(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return /^https?:\/\//i.test(trimmed) ? trimmed : null
}

/** 只放行 http(s) 资源；`allowDataImage` 时额外放行 `data:image/*`。 */
export function safeResourceUrl(
  value: string | null | undefined,
  allowDataImage = false,
): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (allowDataImage && /^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);base64,/i.test(trimmed)) {
    return trimmed
  }
  return null
}

export function Switch(props: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
}): React.ReactNode {
  ensureCss()
  const { checked, onChange, label, disabled } = props
  return (
    <button
      type="button"
      className="wx-switch"
      data-on={checked}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="wx-switch-dot" />
    </button>
  )
}

export type TagTone = 'default' | 'success' | 'warn' | 'error' | 'info'

export function Tag(props: {
  children: React.ReactNode
  beta?: boolean
  tone?: TagTone
  title?: string
}): React.ReactNode {
  ensureCss()
  const { children, beta, tone = 'default', title } = props
  const toneClass = tone === 'default' ? '' : ` wx-tag-${tone}`
  return (
    <span className={`wx-tag${beta ? ' wx-tag-beta' : ''}${toneClass}`} title={title}>
      {children}
    </span>
  )
}

export function Button(props: {
  children: React.ReactNode
  onClick?: () => void
  primary?: boolean
  disabled?: boolean
  loading?: boolean
  ariaLabel?: string
  title?: string
}): React.ReactNode {
  ensureCss()
  const { children, onClick, primary, disabled, loading, ariaLabel, title } = props
  return (
    <button
      type="button"
      className={`wx-button${primary ? ' wx-button-primary' : ''}`}
      aria-label={ariaLabel}
      aria-busy={loading === true}
      title={title}
      disabled={disabled || loading === true}
      onClick={onClick}
    >
      {loading === true && <span className="wx-spinner" aria-hidden="true" />}
      {children}
    </button>
  )
}

export function Spinner(props: { label?: string; size?: number }): React.ReactNode {
  ensureCss()
  const { label, size = 14 } = props
  return (
    <span
      className="wx-spinner"
      role="status"
      aria-label={label}
      style={{ width: size, height: size }}
    >
      {label !== undefined && <span className="wx-sr-only">{label}</span>}
    </span>
  )
}

/** 统一的空 / 加载 / 错误态容器。 */
export function EmptyState(props: {
  icon?: string
  title: string
  description?: string
  action?: React.ReactNode
  tone?: 'default' | 'error'
}): React.ReactNode {
  ensureCss()
  const { icon, title, description, action, tone = 'default' } = props
  return (
    <div className="wx-empty" role={tone === 'error' ? 'alert' : 'status'}>
      {icon !== undefined && (
        <span className="wx-empty-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <p
        className="wx-empty-title"
        style={tone === 'error' ? { color: 'var(--wx-error)' } : undefined}
      >
        {title}
      </p>
      {description !== undefined && description.length > 0 && (
        <p className="wx-empty-desc">{description}</p>
      )}
      {action !== undefined && <div className="wx-empty-action">{action}</div>}
    </div>
  )
}

/** 统一的加载态：转圈 + 文案，避免「空白 + 一行小字」的廉价感。 */
export function LoadingState(props: { label: string; hint?: string }): React.ReactNode {
  ensureCss()
  const { label, hint } = props
  return (
    <div className="wx-empty" role="status">
      <Spinner label={label} size={18} />
      <p className="wx-empty-title">{label}</p>
      {hint !== undefined && hint.length > 0 && <p className="wx-empty-desc">{hint}</p>}
    </div>
  )
}

export function IconTile(props: {
  icon?: string | null
  glyph?: string
  name: string
  size: number
  tint?: string
}): React.ReactNode {
  ensureCss()
  const { icon, glyph, name, size, tint } = props
  const [failed, setFailed] = React.useState(false)
  const radius = Math.max(6, Math.round(size * 0.24))
  const style: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: radius,
    background: tint ?? 'var(--wx-bg-layer-1)',
    border: tint ? '0' : '1px solid var(--wx-border-l2)',
    fontSize: Math.round(size * 0.5),
    color: 'var(--wx-label-secondary)',
  }
  const src = safeResourceUrl(icon, true)
  if (src !== null && !failed) {
    return (
      <span className="wx-icon-fallback" style={style}>
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </span>
    )
  }
  const text = glyph ?? name.slice(0, 1).toUpperCase()
  return (
    <span className="wx-icon-fallback" style={style} aria-hidden="true">
      {text}
    </span>
  )
}

export function Modal(props: {
  open: boolean
  title: string
  closeLabel: string
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
}): React.ReactNode {
  ensureCss()
  const { open, title, closeLabel, onClose, children, footer } = props
  const titleId = React.useId()
  const cardRef = React.useRef<HTMLDivElement | null>(null)
  const restoreRef = React.useRef<HTMLElement | null>(null)
  // onClose 每次渲染都是新函数，不能进 effect 依赖，否则弹层每帧抢一次焦点。
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose

  React.useEffect(() => {
    if (!open) return undefined
    restoreRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const card = cardRef.current
    const focusables = (): HTMLElement[] =>
      card === null
        ? []
        : Array.from(
            card.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((element) => element.offsetParent !== null)
    const first = focusables()[0]
    first?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusables()
      if (items.length === 0) return
      const firstItem = items[0]
      const lastItem = items[items.length - 1]
      if (event.shiftKey && document.activeElement === firstItem) {
        event.preventDefault()
        lastItem.focus()
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault()
        firstItem.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
      restoreRef.current?.focus?.()
    }
  }, [open])

  if (!open) return null
  // 弹层必须挂到 body：框架的祖先容器常带 transform / filter，会让
  // position:fixed 退化成相对该祖先定位，浮层会落到网格中间并遮挡卡片。
  return createPortal(
    <div
      className="wx-modal-mask"
      onClick={() => onCloseRef.current()}
      data-testid="wx-modal-mask"
    >
      <div
        ref={cardRef}
        className="wx-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="wx-modal-head">
          <h3 className="wx-modal-title" id={titleId}>
            {title}
          </h3>
          <button
            type="button"
            className="wx-modal-close wx-button"
            onClick={() => onCloseRef.current()}
          >
            {closeLabel}
          </button>
        </div>
        <div className="wx-modal-body">{children}</div>
        {footer === undefined ? null : (
          <div style={{ padding: '0 18px 16px', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
