/**
 * 设置面板 · 外观（P3-13）。
 *
 * 之前外观只有密度 / 字号 / 代码字体，明暗只能跟随系统；`AppearanceControls`
 * 组件写好了但没有任何入口。这里补上：
 *   - 明 / 暗 / 跟随系统 三档；
 *   - 密度 / 字号 / 代码字体；
 *   - 语言（切换后整页刷新，框架的 locale 是启动时加载的）。
 *
 * 主题写 `body[data-ds-dark-theme]`，与框架 `ThemePresenter` 同一套属性，
 * 不另起一套 class。
 */
import React from 'react'
import { AGENT_CSS, AgentButton, Hint, StatusChip } from '@/features/agent/tabs/shared'
import { changeLocale } from './rpc-bridge'

type Density = 'compact' | 'comfortable'
type FontSize = 'small' | 'normal' | 'large'
type ThemeMode = 'system' | 'light' | 'dark'

interface AppearanceState {
  density: Density
  fontSize: FontSize
  codeFont: string
  theme: ThemeMode
}

const KEY = 'wexora-appearance'
const DEFAULT: AppearanceState = {
  density: 'comfortable',
  fontSize: 'normal',
  codeFont: 'ui-monospace, Consolas, monospace',
  theme: 'system',
}

function read(): AppearanceState {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw === null) return { ...DEFAULT }
    const parsed = JSON.parse(raw) as Partial<AppearanceState>
    return {
      density: parsed.density === 'compact' ? 'compact' : 'comfortable',
      fontSize: parsed.fontSize === 'small' || parsed.fontSize === 'large' ? parsed.fontSize : 'normal',
      codeFont: typeof parsed.codeFont === 'string' && parsed.codeFont.length > 0 ? parsed.codeFont : DEFAULT.codeFont,
      theme: parsed.theme === 'light' || parsed.theme === 'dark' ? parsed.theme : 'system',
    }
  } catch {
    return { ...DEFAULT }
  }
}

function applyTheme(mode: ThemeMode): void {
  const body = document.body
  if (mode === 'system') {
    body.removeAttribute('data-ds-dark-theme')
    return
  }
  if (mode === 'dark') {
    body.setAttribute('data-ds-dark-theme', '')
    return
  }
  body.removeAttribute('data-ds-dark-theme')
}

export function AppearanceSection(): React.ReactNode {
  const [value, setValue] = React.useState<AppearanceState>(() => read())
  const [language, setLanguage] = React.useState<string>(() => {
    try {
      return localStorage.getItem('wexora-language') ?? 'zh'
    } catch {
      return 'zh'
    }
  })
  const [notice, setNotice] = React.useState('')

  const update = (patch: Partial<AppearanceState>): void => {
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
    if (patch.theme !== undefined) applyTheme(next.theme)
    setNotice('已保存')
  }

  const changeLanguage = (next: string): void => {
    setLanguage(next)
    try {
      localStorage.setItem('wexora-language', next)
    } catch {
      /* ignore */
    }
    document.documentElement.lang = next
    // P5-6：优先走框架的运行时切换（不丢滚动位置与输入草稿）；
    // 桥未就绪时（装配早期）退回整页刷新。
    if (!changeLocale(next)) window.location.reload()
  }

  return (
    <div className="wx-agent-card">
      <style>{AGENT_CSS}</style>

      <div className="wx-agent-row">
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">主题</span>
          <span className="wx-agent-row-meta">明暗与「跟随系统」三档；切换立即生效。</span>
        </div>
        <StatusChip color="muted" label={value.theme === 'system' ? '跟随系统' : value.theme === 'dark' ? '暗色' : '亮色'} />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <AgentButton label="跟随系统" disabled={value.theme === 'system'} onClick={() => update({ theme: 'system' })} />
          <AgentButton label="亮色" disabled={value.theme === 'light'} onClick={() => update({ theme: 'light' })} />
          <AgentButton label="暗色" disabled={value.theme === 'dark'} onClick={() => update({ theme: 'dark' })} />
        </div>
      </div>

      <div className="wx-agent-row" style={{ marginTop: 16 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">密度</span>
        </div>
        <select
          value={value.density}
          onChange={(event) => update({ density: event.target.value as Density })}
          style={{ minWidth: 120 }}
        >
          <option value="comfortable">舒适</option>
          <option value="compact">紧凑</option>
        </select>
      </div>

      <div className="wx-agent-row" style={{ marginTop: 12 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">字体大小</span>
        </div>
        <select
          value={value.fontSize}
          onChange={(event) => update({ fontSize: event.target.value as FontSize })}
          style={{ minWidth: 120 }}
        >
          <option value="small">小</option>
          <option value="normal">标准</option>
          <option value="large">大</option>
        </select>
      </div>

      <div className="wx-agent-row" style={{ marginTop: 12 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">语言</span>
          <span className="wx-agent-row-meta">切换后整页刷新（框架的文案在启动时加载）。</span>
        </div>
        <select value={language} onChange={(event) => changeLanguage(event.target.value)} style={{ minWidth: 120 }}>
          <option value="zh">中文</option>
          <option value="en">English</option>
        </select>
      </div>

      <div className="wx-agent-row" style={{ marginTop: 12 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">代码字体</span>
        </div>
        <input
          value={value.codeFont}
          onChange={(event) => update({ codeFont: event.target.value })}
          style={{ minWidth: 240 }}
        />
      </div>

      {notice.length > 0 ? <Hint text={notice} /> : null}
    </div>
  )
}