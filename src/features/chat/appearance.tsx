/**
 * 外观设置（P8-12）：密度 / 字体大小 / 代码字体。
 *
 * 存 localStorage（壳静态端口每次启动会变，但外观偏好丢失可接受；
 * 后续可迁到后端 settings）。
 */
import React from 'react'

type Density = 'compact' | 'comfortable'
type FontSize = 'small' | 'normal' | 'large'

interface Appearance {
  density: Density
  fontSize: FontSize
  codeFont: string
  /** P3-13：明 / 暗 / 跟随系统。 */
  theme?: 'system' | 'light' | 'dark'
}

const KEY = 'wexora-appearance'
const DEFAULT: Appearance = { density: 'comfortable', fontSize: 'normal', codeFont: 'ui-monospace, Consolas, monospace' }

function read(): Appearance {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw === null) return { ...DEFAULT }
    const parsed = JSON.parse(raw) as Partial<Appearance>
    return {
      density: parsed.density === 'compact' ? 'compact' : 'comfortable',
      fontSize: parsed.fontSize === 'small' || parsed.fontSize === 'large' ? parsed.fontSize : 'normal',
      codeFont: typeof parsed.codeFont === 'string' && parsed.codeFont.length > 0 ? parsed.codeFont : DEFAULT.codeFont,
    }
  } catch {
    return { ...DEFAULT }
  }
}

export function applyAppearance(): Appearance {
  const value = read()
  const root = document.documentElement
  root.style.setProperty('--wx-density', value.density === 'compact' ? '0' : '1')
  root.style.setProperty('--wx-text-base', value.fontSize === 'small' ? '12.5px' : value.fontSize === 'large' ? '15px' : '13.5px')
  root.style.setProperty('--wx-code-font', value.codeFont)
  // P3-13：主题。`system` 时不写属性，交给框架按 prefers-color-scheme 决定。
  if (value.theme === 'dark') document.body.setAttribute('data-ds-dark-theme', '')
  else document.body.removeAttribute('data-ds-dark-theme')
  return value
}

export function AppearanceControls(): React.ReactNode {
  const [open, setOpen] = React.useState(false)
  const [value, setValue] = React.useState<Appearance>(() => applyAppearance())
  const [language, setLanguage] = React.useState<string>(() => {
    try {
      return localStorage.getItem('wexora-language') ?? 'zh'
    } catch {
      return 'zh'
    }
  })

  const changeLanguage = (next: string): void => {
    setLanguage(next)
    try {
      localStorage.setItem('wexora-language', next)
    } catch {
      /* ignore */
    }
    document.documentElement.lang = next
    window.location.reload()
  }

  const update = (patch: Partial<Appearance>): void => {
    const next = { ...value, ...patch }
    setValue(next)
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      /* ignore */
    }
    const root = document.documentElement
    root.style.setProperty('--wx-density', next.density === 'compact' ? '0' : '1')
    root.style.setProperty('--wx-text-base', next.fontSize === 'small' ? '12.5px' : next.fontSize === 'large' ? '15px' : '13.5px')
    root.style.setProperty('--wx-code-font', next.codeFont)
  }

  return (
    <div style={{ position: 'fixed', left: 14, bottom: 14, zIndex: 9998 }}>
      <button
        type="button"
        title="外观"
        onClick={() => setOpen((current) => !current)}
        style={{
          width: 34,
          height: 34,
          borderRadius: 999,
          border: '1px solid var(--wx-border-l2)',
          background: 'var(--wx-bg-layer-1)',
          color: 'var(--wx-label-secondary)',
          cursor: 'pointer',
        }}
      >
        ⚙
      </button>
      {open && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            bottom: 42,
            width: 240,
            padding: 12,
            background: 'var(--wx-bg-layer-1)',
            border: '1px solid var(--wx-border-l2)',
            borderRadius: 12,
            boxShadow: '0 8px 30px rgba(0,0,0,0.2)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <label style={{ fontSize: 12, color: 'var(--wx-label-secondary)' }}>
            密度
            <select
              value={value.density}
              onChange={(event) => update({ density: event.target.value as Density })}
              style={{ width: '100%', marginTop: 4 }}
            >
              <option value="comfortable">舒适</option>
              <option value="compact">紧凑</option>
            </select>
          </label>
          <label style={{ fontSize: 12, color: 'var(--wx-label-secondary)' }}>
            字体大小
            <select
              value={value.fontSize}
              onChange={(event) => update({ fontSize: event.target.value as FontSize })}
              style={{ width: '100%', marginTop: 4 }}
            >
              <option value="small">小</option>
              <option value="normal">标准</option>
              <option value="large">大</option>
            </select>
          </label>
          <label style={{ fontSize: 12, color: 'var(--wx-label-secondary)' }}>
            语言
            <select
              value={language}
              onChange={(event) => changeLanguage(event.target.value)}
              style={{ width: '100%', marginTop: 4 }}
            >
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <label style={{ fontSize: 12, color: 'var(--wx-label-secondary)' }}>
            代码字体
            <input
              value={value.codeFont}
              onChange={(event) => update({ codeFont: event.target.value })}
              style={{ width: '100%', marginTop: 4 }}
            />
          </label>
        </div>
      )}
    </div>
  )
}
