/**
 * 设置面板 · 上下文设置（P1-3 / P1-4）。
 *
 * 两个开关都直接影响模型行为，但都不该默认打开：
 *   - 保留推理链：把上一轮 thinking 回灌给模型。省得它重复推导，但多花 token。
 *     Anthropic 侧必须带签名，签名缺失时后端只回正文。
 *   - 推理预算：扩展思考的 token 上限。0 = 不启用。
 */

import React from 'react'
import type { AgentHost } from '../host'
import { AGENT_CSS, AgentButton, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'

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
    <div className="wx-agent-card">
      <style>{AGENT_CSS}</style>

      <div className="wx-agent-row">
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('contextReasoningTitle')}</span>
          <span className="wx-agent-row-meta">{t('contextReasoningHint')}</span>
        </div>
        <StatusChip
          color={keepReasoning ? 'ok' : 'muted'}
          label={keepReasoning ? t('contextOn') : t('contextOff')}
        />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <AgentButton
            label={keepReasoning ? t('contextDisable') : t('contextEnable')}
            disabled={busy || loading}
            onClick={() => void save({ keepReasoning: !keepReasoning })}
          />
        </div>
      </div>

      <div className="wx-agent-row" style={{ marginTop: 16 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('contextBudgetTitle')}</span>
          <span className="wx-agent-row-meta">{t('contextBudgetHint')}</span>
        </div>
        <StatusChip
          color={budget > 0 ? 'ok' : 'muted'}
          label={budget > 0 ? `${budget}` : t('contextOff')}
        />
      </div>
      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          {BUDGET_PRESETS.map((value) => (
            <AgentButton
              key={value}
              label={value === 0 ? t('contextBudgetOff') : `${value}`}
              disabled={busy || loading || value === budget}
              onClick={() => void save({ thinkingBudget: value })}
            />
          ))}
        </div>
      </div>

      {notice.length > 0 ? <Hint text={notice} /> : null}
      {error.length > 0 ? <ErrorText text={error} /> : null}
    </div>
  )
}