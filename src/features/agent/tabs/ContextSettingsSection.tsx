/**
 * 设置面板 · 上下文设置（P1-3 / P1-4）。
 * 布局与「系统」设置一致：行内左侧标题/说明，右侧 Switch 或横向胶囊选项。
 */

import React from 'react'
import type { AgentHost } from '../host'
import { AGENT_CSS, ErrorText, Hint, messageOf, type Translate } from './shared'
import '../../shared/settings-sections.css'

export interface ContextSettingsSectionProps {
  host: AgentHost
  t: Translate
}

const BUDGET_PRESETS = [0, 2_000, 8_000, 32_000]

export function ContextSettingsSection(props: ContextSettingsSectionProps): React.ReactNode {
  const { host, t } = props
  const [keepReasoning, setKeepReasoning] = React.useState(false)
  const [budget, setBudget] = React.useState(0)
  const [revision, setRevision] = React.useState<number | undefined>(undefined)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const value = await host.contextSettings()
      setKeepReasoning(value.keepReasoning)
      setBudget(value.thinkingBudget)
      setRevision(value.revision)
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, t])

  React.useEffect(() => {
    void load().catch(() => undefined)
  }, [load])

  const save = async (patch: { keepReasoning?: boolean; thinkingBudget?: number }): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const value = await host.setContextSettings({ ...patch, revision })
      setKeepReasoning(value.keepReasoning)
      setBudget(value.thinkingBudget)
      setRevision(value.revision)
      setNotice(t('contextSaved'))
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wx-settings-section">
      <style>{AGENT_CSS}</style>
      <div className="wx-settings-section__head">
        <h2 className="wx-settings-section__title">{t('contextSectionTitle')}</h2>
      </div>

      <div className="wx-settings-card wx-settings-card--flush">
        <div className="wx-settings-row">
          <div className="wx-settings-row__main">
            <span className="wx-settings-row__title">{t('contextReasoningTitle')}</span>
            <span className="wx-settings-row__desc">{t('contextReasoningHint')}</span>
          </div>
          <div className="wx-settings-row__aside">
            <button
              type="button"
              role="switch"
              aria-checked={keepReasoning}
              aria-label={t('contextReasoningTitle')}
              className="wx-settings-switch"
              data-on={keepReasoning ? 'true' : 'false'}
              disabled={busy || loading}
              onClick={() => void save({ keepReasoning: !keepReasoning })}
            >
              <span className="wx-settings-switch__dot" />
            </button>
          </div>
        </div>

        <div className="wx-settings-row">
          <div className="wx-settings-row__main">
            <span className="wx-settings-row__title">{t('contextBudgetTitle')}</span>
            <span className="wx-settings-row__desc">{t('contextBudgetHint')}</span>
          </div>
          <div className="wx-settings-row__aside">
            {BUDGET_PRESETS.map((value) => (
              <button
                key={value}
                type="button"
                className="wx-settings-pill"
                data-active={value === budget ? 'true' : undefined}
                aria-pressed={value === budget}
                disabled={busy || loading}
                onClick={() => {
                  if (value !== budget) void save({ thinkingBudget: value })
                }}
              >
                {value === 0 ? t('contextBudgetOff') : `${value}`}
              </button>
            ))}
          </div>
        </div>
      </div>

      {notice.length > 0 ? <Hint text={notice} /> : null}
      {error.length > 0 ? <ErrorText text={error} /> : null}
    </div>
  )
}
