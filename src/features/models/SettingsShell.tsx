/**
 * 最小设置外壳（sidebar.settings 占位方）。
 *
 * 这一层由 `@deepseek-ai/dsh-client-ui-settings-general` 提供，Wexora 没有
 * 安装该包，因此这里镜像它的组合面：侧栏脚触发行 + 居中面板 + 左侧 section 导航，
 * 内容全部由 `settings.section` slot 的注册方提供（模型页即其一）。文案与图标走
 * 框架的 primitives 与 --wx-* token，不自绘视觉。
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'

/** 最小可观察源（与框架 ui-slots 的 HostObservable 同形，本地镜像以避免 ambient 遮蔽）。 */
type HostObservable<T> = {
  getSnapshot(): T
  subscribe(fn: () => void): () => void
}

/** 选择器 hook（与框架 ui-slots 的 SnapshotSelectorHook 同形）。 */
type SnapshotSelectorHook<T> = <S>(sel: (s: T) => S, eq?: (a: S, b: S) => boolean) => S

/** 本外壳声明的子 slot。 */
type ShellChild = 'settings.trigger' | 'settings.header' | 'settings.close' | 'settings.section'

/** 子 slot 渲染口（宽松签名；register 的组件约束仍会校验）。 */
type RenderSlot = (key: ShellChild, owner?: any, opts?: any) => ReactNode

/** 解析 list 标签（字符串或按当前 locale 重算的 thunk）。 */
function resolveLabel(label: string | (() => string) | undefined): string | undefined {
  if (label === undefined) return undefined
  return typeof label === 'function' ? label() : label
}

/** 一个设置页的导航行。 */
export interface SettingsSectionRow {
  id: string
  order: number
  label: string
}

export interface SettingsShellProps {
  /** 侧栏是否渲染宽内容（false = 56px rail）。 */
  wide: boolean
  /** 声明出的子 slot 渲染口。 */
  renderSlot: RenderSlot
  /** `settings.section` 账本的选择器 hook。 */
  useSections: SnapshotSelectorHook<SettingsSectionRow[]>
}

const overlay: React.CSSProperties = {
  zIndex: 1000,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  position: 'fixed',
  inset: 0,
}

const mask: React.CSSProperties = {
  background: 'var(--wx-bg-mask-1)',
  backdropFilter: 'var(--wx-mask-blur)',
  position: 'absolute',
  inset: 0,
}

const panel: React.CSSProperties = {
  zIndex: 1,
  background: 'var(--wx-bg-layer-2)',
  width: 1000,
  maxWidth: 'calc(100vw - 48px)',
  height: 'min(800px, 100vh - 48px)',
  boxShadow: 'var(--wx-shadow-lv3)',
  borderRadius: 24,
  display: 'flex',
  position: 'relative',
  overflow: 'hidden',
}

const nav: React.CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  gap: 18,
  width: 188,
  padding: '22px 12px 0',
  flex: 'none',
}

const navTitle: React.CSSProperties = {
  color: 'var(--wx-label-primary)',
  padding: '0 12px',
  fontSize: 16,
  fontWeight: 500,
  lineHeight: '24px',
}

const navList: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4 }

const navCell: React.CSSProperties = {
  boxSizing: 'border-box',
  cursor: 'pointer',
  height: 40,
  color: 'var(--wx-label-primary)',
  textAlign: 'left',
  background: '0 0',
  border: 'none',
  borderRadius: 12,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '9px 16px 9px 12px',
  fontSize: 14,
  lineHeight: '22px',
}

const navLabel: React.CSSProperties = {
  whiteSpace: 'nowrap',
  textOverflow: 'ellipsis',
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
}

const content: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minWidth: 0,
}

const header: React.CSSProperties = {
  boxSizing: 'border-box',
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'flex-start',
  gap: 8,
  height: 54,
  padding: '20px 14px 8px 10px',
  flex: 'none',
}

const closeButton: React.CSSProperties = {
  cursor: 'pointer',
  width: 28,
  height: 28,
  color: 'var(--wx-label-primary)',
  background: '0 0',
  border: 'none',
  borderRadius: 28,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 0,
}

const options: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  padding: '0 24px 24px',
  overflowY: 'auto',
}

const hiddenLabel: React.CSSProperties = {
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  width: 1,
  height: 1,
  position: 'absolute',
  overflow: 'hidden',
}

const trigger: React.CSSProperties = {
  boxSizing: 'border-box',
  cursor: 'pointer',
  width: 'calc(100% + 4px)',
  height: 42,
  color: 'var(--wx-label-primary)',
  background: '0 0',
  border: 'none',
  borderRadius: 12,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  margin: '4px -2px',
  padding: '0 10px 0 8px',
  fontSize: 14,
  lineHeight: '22px',
  overflow: 'hidden',
}

export function SettingsShell(props: SettingsShellProps): React.ReactNode {
  const { wide, renderSlot, useSections } = props
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState<string | undefined>(undefined)
  const rows = useSections((s) => s)
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement | null>(null)

  const close = useCallback(() => {
    setOpen(false)
    setActiveId(undefined)
  }, [])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    document.addEventListener('keydown', onKeyDown)
    closeRef.current?.focus()
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, close])

  const active = rows.find((row) => row.id === activeId)?.id ?? rows[0]?.id

  return (
    <>
      <button
        type="button"
        style={{
          ...trigger,
          ...(wide
            ? {}
            : { borderRadius: '50%', justifyContent: 'center', gap: 0, width: 36, height: 36, margin: '8px 0 10px', padding: 0 }),
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        {wide ? <Primitives.IconSettingsOutline16 size={16} /> : <Primitives.IconSettingsOutline14 size={18} />}
        {wide && <span>{renderSlot('settings.trigger', { wide })}</span>}
      </button>

      {open && (
        <div style={overlay} role="presentation">
          <div style={mask} aria-hidden="true" onClick={close} />
          <div style={panel} role="dialog" aria-modal="true" aria-labelledby={titleId}>
            <nav style={nav}>
              <div style={navTitle} id={titleId}>
                {renderSlot('settings.header', {})}
              </div>
              <div style={navList}>
                {rows.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    style={{
                      ...navCell,
                      background: row.id === active ? 'var(--wx-sidebar-nav-item-active)' : undefined,
                    }}
                    aria-current={row.id === active ? 'true' : undefined}
                    onClick={() => setActiveId(row.id)}
                  >
                    <span style={navLabel}>{row.label}</span>
                  </button>
                ))}
              </div>
            </nav>
            <div style={content}>
              <div style={header}>
                <span />
                <button ref={closeRef} type="button" style={closeButton} onClick={close}>
                  <Primitives.IconCloseOutline16 size={14} />
                  <span style={hiddenLabel}>{renderSlot('settings.close', {})}</span>
                </button>
              </div>
              <div style={options}>
                {active !== undefined && renderSlot('settings.section', { close }, { only: active })}
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/** `settings.section` 账本源：随 slot 版本与 locale revision 刷新。 */
export function createSectionsSource(ctx: ClientContext): HostObservable<SettingsSectionRow[]> {
  let version = -1
  let revision = -1
  let rows: SettingsSectionRow[] = []
  return {
    getSnapshot: () => {
      const nextVersion = ctx.slots.getVersion('settings.section')
      const nextRevision = ctx.locale.getSnapshot().revision
      if (nextVersion !== version || nextRevision !== revision) {
        version = nextVersion
        revision = nextRevision
        rows = ctx.slots
          .entriesOfSlot('settings.section')
          .map((entry) => ({
            id: entry.options.id ?? '',
            order: entry.options.order ?? 0,
            label: resolveLabel(entry.options.label) ?? '',
          }))
          .sort((a, b) => a.order - b.order)
      }
      return rows
    },
    subscribe: (listener) => {
      const offLedger = ctx.slots.subscribe('settings.section', listener)
      const offLocale = ctx.locale.subscribe(listener)
      return () => {
        offLedger()
        offLocale()
      }
    },
  }
}

