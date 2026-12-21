/**
 * 插件 / 插件市场两个页面共享的小组件：开关、图标方块、标签、弹层。
 *
 * 全部用 inline style + 一小段 CSS（hover / 状态），颜色走 `--wx-*`（桥接框架），
 * 不引入额外依赖，保证在设置分区与整片页面里观感一致。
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
.wx-modal-mask{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--wx-bg-mask-3)}
.wx-modal-card{box-sizing:border-box;width:100%;max-width:600px;max-height:calc(100vh - 64px);display:flex;flex-direction:column;border:1px solid var(--wx-border-l2);border-radius:16px;background:var(--wx-bg-layer-3);box-shadow:var(--wx-shadow-lv3,0 18px 48px rgba(0,0,0,.3));overflow:hidden}
.wx-modal-body{padding:16px 18px;overflow:auto;display:flex;flex-direction:column;gap:12px}
.wx-modal-head{display:flex;align-items:center;gap:8px;padding:14px 18px 0}
.wx-modal-title{margin:0;font-size:16px;font-weight:600;line-height:24px;color:var(--wx-label-primary)}
.wx-modal-close{margin-left:auto;flex:none}
.wx-button{box-sizing:border-box;height:30px;padding:0 12px;border:1px solid var(--wx-border-l2);background:0 0;color:var(--wx-label-primary);border-radius:8px;font-size:13px;line-height:20px;font-family:inherit;cursor:pointer;white-space:nowrap}
.wx-button:hover:not(:disabled){background:var(--wx-interactive-bg-hover)}
.wx-button:disabled{opacity:.4;cursor:default}
.wx-button-primary{border-color:var(--wx-button-primary-fill);background:var(--wx-button-primary-fill);color:var(--wx-label-primary-foreground)}
.wx-button-primary:hover:not(:disabled){background:var(--wx-button-primary-fill);filter:brightness(1.04)}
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

export function Tag(props: { children: React.ReactNode; beta?: boolean }): React.ReactNode {
  ensureCss()
  return <span className={`wx-tag${props.beta ? ' wx-tag-beta' : ''}`}>{props.children}</span>
}

export function Button(props: {
  children: React.ReactNode
  onClick?: () => void
  primary?: boolean
  disabled?: boolean
  ariaLabel?: string
  title?: string
}): React.ReactNode {
  ensureCss()
  const { children, onClick, primary, disabled, ariaLabel, title } = props
  return (
    <button
      type="button"
      className={`wx-button${primary ? ' wx-button-primary' : ''}`}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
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
  if (icon && !failed) {
    return (
      <span className="wx-icon-fallback" style={style}>
        <img
          src={icon}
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
  React.useEffect(() => {
    if (!open) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])
  if (!open) return null
  // 弹层必须挂到 body：框架的祖先容器常带 transform / filter，会让
  // position:fixed 退化成相对该祖先定位，浮层会落到网格中间并遮挡卡片。
  return createPortal(
    <div className="wx-modal-mask" onClick={onClose}>
      <div
        className="wx-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="wx-modal-head">
          <h3 className="wx-modal-title">{title}</h3>
          <button
            type="button"
            className="wx-modal-close wx-button"
            onClick={onClose}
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
