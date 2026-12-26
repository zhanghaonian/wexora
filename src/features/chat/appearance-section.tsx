/**
 * 设置 → 通用 → Wexora 外观补充项（密度 / 字号 / 代码字体）。
 * 挂在官方 `settings.general.item`，行高、内边距与底部分隔线对齐官方通用设置项。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { readAppearance, saveAppearance, type Appearance, type Density, type FontSize } from './appearance'
import '../shared/settings-sections.css'

export function AppearanceSection(): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS)
  const [value, setValue] = React.useState<Appearance>(() => readAppearance())
  const [savedTick, setSavedTick] = React.useState(false)
  const timerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const update = (patch: Partial<Appearance>): void => {
    const next = { ...value, ...patch }
    setValue(next)
    saveAppearance(next)
    setSavedTick(true)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setSavedTick(false), 1500)
  }

  return (
    <div className="wx-appearance-settings">
      <div className="wx-settings-row">
        <div className="wx-settings-row__main">
          <span className="wx-settings-row__title">{tUi('conversationDensity')}</span>
          <span className="wx-settings-row__desc">{tUi('compactModeTightensProcessGroup')}</span>
        </div>
        <div className="wx-settings-row__aside">
          <select
            className="wx-settings-select"
            aria-label={tUi('conversationDensity')}
            value={value.density}
            onChange={(event) => update({ density: event.target.value as Density })}
          >
            <option value="comfortable">{tUi('comfortable')}</option>
            <option value="compact">{tUi('compact')}</option>
          </select>
        </div>
      </div>

      <div className="wx-settings-row">
        <div className="wx-settings-row__main">
          <span className="wx-settings-row__title">{tUi('bodyFontSize')}</span>
          <span className="wx-settings-row__desc">{tUi('adjustsMarkdownBodyFontSize')}</span>
        </div>
        <div className="wx-settings-row__aside">
          <select
            className="wx-settings-select"
            aria-label={tUi('bodyFontSize')}
            value={value.fontSize}
            onChange={(event) => update({ fontSize: event.target.value as FontSize })}
          >
            <option value="small">{tUi('small13px')}</option>
            <option value="normal">{tUi('standard16px')}</option>
            <option value="large">{tUi('large17px')}</option>
          </select>
        </div>
      </div>

      <div className="wx-settings-row">
        <div className="wx-settings-row__main">
          <span className="wx-settings-row__title">{tUi('codeFont')}</span>
          <span className="wx-settings-row__desc">{tUi('appliesToCodeBlocksAnd')}</span>
        </div>
        <div className="wx-settings-row__aside">
          <input
            className="wx-settings-field wx-appearance-codefont"
            style={{ fontFamily: value.codeFont }}
            aria-label={tUi('codeFont')}
            title={value.codeFont}
            value={value.codeFont}
            onChange={(event) => update({ codeFont: event.target.value })}
          />
          {savedTick ? <span className="wx-appearance-saved">{tUi('saved')}</span> : null}
        </div>
      </div>
    </div>
  )
}
