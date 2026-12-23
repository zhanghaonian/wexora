/**
 * 设置面板 · 网络出站策略（P0-8）。
 *
 * 后端 `networkPolicy.get/set` 早就有，但没有任何 UI 入口，用户无法知道
 * agent 能访问哪些域名。这里补上：
 *   - 空列表 = 不限制（显式警告，避免用户以为已经限制）；
 *   - 非空 = 只允许列表内的域名及其子域名；
 *   - 提供「常用开发站点」预设，省去手打。
 *
 * 域名校验只挡明显非法的输入（空格 / 协议头 / 路径），真正的匹配在后端
 * `isHostAllowed`，前端不做二次判断。
 */

import React from 'react'
import type { AgentHost } from '../host'
import { AGENT_CSS, AgentButton, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'

export interface NetworkPolicySectionProps {
  host: AgentHost
  t: Translate
}

/** 常用开发站点预设：包管理器 / 文档 / 代码托管。 */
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
    <div className="wx-agent-card">
      <style>{AGENT_CSS}</style>
      <div className="wx-agent-row">
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('networkTitle')}</span>
          <span className="wx-agent-row-meta">{t('networkSubtitle')}</span>
        </div>
        <StatusChip
          color={restricted ? 'ok' : 'warn'}
          label={restricted ? t('networkRestricted') : t('networkEmptyWarning')}
        />
      </div>

      <textarea
        className="wx-agent-input"
        style={{ width: '100%', minHeight: 120, marginTop: 8, fontFamily: 'var(--ds-font-mono, monospace)' }}
        placeholder={t('networkPlaceholder')}
        value={text}
        disabled={busy || loading}
        onChange={(event) => setText(event.target.value)}
      />

      <div className="wx-agent-row" style={{ marginTop: 8 }}>
        <div className="wx-agent-row-main">
          <AgentButton label={t('networkSave')} disabled={busy || loading} onClick={onSave} />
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
      </div>

      {notice.length > 0 ? <Hint text={notice} /> : null}
      {error.length > 0 ? <ErrorText text={error} /> : null}
    </div>
  )
}