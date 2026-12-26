/**
 * 设置面板 · 网络出站策略（P0-8）。
 * 使用与系统 / 模型一致的设置分区外壳：标题在外、卡片全宽、操作按钮横排。
 */

import React from 'react'
import type { AgentHost } from '../host'
import { AGENT_CSS, AgentButton, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'
import '../../shared/settings-sections.css'

export interface NetworkPolicySectionProps {
  host: AgentHost
  t: Translate
}

const DEV_PRESET = [
  'github.com',
  'raw.githubusercontent.com',
  'npmjs.com',
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'nodejs.org',
  'docs.python.org',
  'stackoverflow.com',
]

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i

function parseDomains(text: string): { domains: string[]; invalid: string[] } {
  const domains: string[] = []
  const invalid: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const value = raw.trim().toLowerCase()
    if (value.length === 0) continue
    if (!DOMAIN_RE.test(value)) {
      invalid.push(value)
      continue
    }
    if (!domains.includes(value)) domains.push(value)
  }
  return { domains, invalid }
}

export function NetworkPolicySection(props: NetworkPolicySectionProps): React.ReactNode {
  const { host, t } = props
  const [text, setText] = React.useState('')
  const [saved, setSaved] = React.useState<string[]>([])
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const domains = await host.networkPolicyGet()
      setSaved(domains)
      setText(domains.join('\n'))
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

  const save = async (domains: string[]): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await host.networkPolicySet(domains)
      setSaved(next)
      setText(next.join('\n'))
      setNotice(t('networkSaved'))
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  const onSave = (): void => {
    const { domains, invalid } = parseDomains(text)
    if (invalid.length > 0) {
      setError(`${t('networkInvalid')}：${invalid.join(', ')}`)
      return
    }
    void save(domains)
  }

  const restricted = saved.length > 0

  return (
    <div className="wx-settings-section">
      <style>{AGENT_CSS}</style>
      <div className="wx-settings-section__head">
        <div className="wx-settings-section__headrow">
          <h2 className="wx-settings-section__title">{t('networkTitle')}</h2>
          <StatusChip
            color={restricted ? 'var(--wx-success)' : 'var(--wx-warn)'}
            label={restricted ? t('networkStatusRestricted') : t('networkStatusOpen')}
          />
        </div>
        <p className="wx-settings-section__subtitle">{t('networkSubtitle')}</p>
      </div>

      <div className="wx-settings-card">
        <textarea
          className="wx-settings-field"
          style={{ fontFamily: 'var(--ds-font-mono, ui-monospace, monospace)' }}
          placeholder={t('networkPlaceholder')}
          value={text}
          disabled={busy || loading}
          onChange={(event) => setText(event.target.value)}
        />
        <p className="wx-settings-statusline">{restricted ? t('networkRestricted') : t('networkEmptyWarning')}</p>

        <div className="wx-settings-actions">
          <AgentButton variant="primary" label={t('networkSave')} disabled={busy || loading} onClick={onSave} />
          <AgentButton
            label={t('networkPresetDev')}
            disabled={busy || loading}
            onClick={() => void save(DEV_PRESET)}
          />
          <AgentButton
            label={t('networkClear')}
            variant="danger"
            disabled={busy || loading || saved.length === 0}
            onClick={() => void save([])}
          />
        </div>

        {notice.length > 0 ? <Hint text={notice} /> : null}
        {error.length > 0 ? <ErrorText text={error} /> : null}
      </div>
    </div>
  )
}
