/**
 * 外观偏好（密度 / 字体大小 / 代码字体）。
 *
 * P1-6 修复：
 *   - 不再写/删 `body[data-ds-dark-theme]`——明暗主题由官方 `theme` 运行时独占维护，
 *     旧实现启动时 `removeAttribute` 会把官方暗色主题抹掉；
 *   - 桥接官方 token（`--ds-font-family-code`、`--dsw-font-markdown-base`），
 *     让设置真正作用到对话正文与代码块，而不只是自绘 `--wx-*` 变量；
 *   - `applyAppearance` 与 `update` 共用同一套 `applyAppearanceValues`，不再两份逻辑漂移。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { changeTheme } from './rpc-bridge'

export type Density = 'compact' | 'comfortable'
export type FontSize = 'small' | 'normal' | 'large'
export type ThemeMode = 'system' | 'light' | 'dark'

export interface Appearance {
  density: Density
  fontSize: FontSize
  codeFont: string
  theme: ThemeMode
}

export const APPEARANCE_KEY = 'wexora-appearance'
export const APPEARANCE_DEFAULT: Appearance = {
  density: 'comfortable',
  fontSize: 'normal',
  codeFont: 'ui-monospace, Consolas, monospace',
  theme: 'system',
}

export function readAppearance(): Appearance {
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY)
    if (raw === null) return { ...APPEARANCE_DEFAULT }
    const parsed = JSON.parse(raw) as Partial<Appearance>
    return {
      density: parsed.density === 'compact' ? 'compact' : 'comfortable',
      fontSize: parsed.fontSize === 'small' || parsed.fontSize === 'large' ? parsed.fontSize : 'normal',
      codeFont: typeof parsed.codeFont === 'string' && parsed.codeFont.length > 0 ? parsed.codeFont : APPEARANCE_DEFAULT.codeFont,
      theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : 'system',
    }
  } catch {
    return { ...APPEARANCE_DEFAULT }
  }
}

export function applyAppearanceValues(value: Appearance): void {
  const root = document.documentElement
  root.style.setProperty('--wx-density', value.density === 'compact' ? '0' : '1')
  root.style.setProperty('--wx-text-base', value.fontSize === 'small' ? '12.5px' : value.fontSize === 'large' ? '15px' : '13.5px')
  root.style.setProperty('--wx-code-font', value.codeFont)
  root.style.setProperty('--ds-font-family-code', value.codeFont)
  if (value.fontSize === 'small') {
    root.style.setProperty('--dsw-font-markdown-base', '13px/24px var(--dsw-font-family)')
  } else if (value.fontSize === 'large') {
    root.style.setProperty('--dsw-font-markdown-base', '17px/28px var(--dsw-font-family)')
  } else {
    root.style.removeProperty('--dsw-font-markdown-base')
  }
}

export function saveAppearance(value: Appearance): void {
  try {
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify(value))
  } catch {
    /* ignore */
  }
  applyAppearanceValues(value)
}

export function applyAppearance(): Appearance {
  const value = readAppearance()
  applyAppearanceValues(value)
  return value
}

/** 保留的浮动快捷按钮（若外部挂载则可用；主入口在「设置 → 通用」里）。 */
export function AppearanceControls(): React.ReactNode {
  const tUi = useT(WEXORA_CHAT_NS);
  const [open, setOpen] = React.useState(false)
  const [value, setValue] = React.useState<Appearance>(() => applyAppearance())

  const update = (patch: Partial<Appearance>): void => {
    const next = { ...value, ...patch }
    setValue(next)
    saveAppearance(next)
    if (patch.theme !== undefined) changeTheme(next.theme)
  }

  return (
    <div style={{ position: 'fixed', left: 14, bottom: 14, zIndex: 9998 }}>
      <button type="button" title={tUi('appearance')} onClick={() => setOpen((current) => !current)}>
        ⚙
      </button>
      {open && (
        <div style={{ position: 'absolute', left: 0, bottom: 42, width: 240, padding: 12, background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <select value={value.density} onChange={(event) => update({ density: event.target.value as Density })}>
            <option value="comfortable">{tUi('comfortable')}</option>
            <option value="compact">{tUi('compact')}</option>
          </select>
          <select value={value.fontSize} onChange={(event) => update({ fontSize: event.target.value as FontSize })}>
            <option value="small">{tUi('small')}</option>
            <option value="normal">{tUi('standard')}</option>
            <option value="large">{tUi('large')}</option>
          </select>
        </div>
      )}
    </div>
  )
}
