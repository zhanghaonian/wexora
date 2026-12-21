/**
 * 智能体页 · 工具标签页。
 *
 * `tool.list` 返回注册表里的全部工具（含已停用的），每条带 category /
 * approval / enabled。这里只做启停与搜索；工具入参 schema 不在管理面展开。
 */

import React from 'react'
import type { AgentHost, ToolView } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  type Translate,
} from './shared'

export interface ToolsTabProps {
  host: AgentHost
  t: Translate
}

export function ToolsTab(props: ToolsTabProps): React.ReactNode {
  const { host, t } = props
  const [tools, setTools] = React.useState<ToolView[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [query, setQuery] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      setTools(await host.toolList())
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const toggle = (tool: ToolView, enabled: boolean): void => {
    if (busy) return
    setBusy(true)
    void host
      .toolSetEnabled(tool.name, enabled)
      .then(() => load())
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const filter = query.trim().toLowerCase()
  const visible = tools.filter((tool) =>
    filter.length === 0
    || tool.name.toLowerCase().includes(filter)
    || tool.description.toLowerCase().includes(filter),
  )

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <input
          className="wx-agent-search"
          placeholder={t('toolSearch')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
      </div>

      <ErrorText text={error} />

      {visible.length === 0 ? (
        loading
          ? <Hint text={t('loading')} />
          : <EmptyState text={tools.length === 0 ? t('toolsEmpty') : t('toolNoMatch')} />
      ) : (
        <div className="wx-agent-card">
          {visible.map((tool) => (
            <div key={tool.name} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{tool.name}</span>
                <span className="wx-agent-row-meta">
                  {tool.description}
                  {tool.approval === 'always' && tool.reason.length > 0
                    ? ` · ${t('toolReason')}: ${tool.reason}`
                    : ''}
                </span>
              </div>
              <StatusChip label={tool.category} color="var(--wx-label-tertiary)" />
              <StatusChip
                label={tool.approval === 'always' ? t('toolApprovalAlways') : t('toolApprovalNever')}
                color={tool.approval === 'always' ? 'var(--wx-state-business-primary)' : 'var(--wx-label-tertiary)'}
              />
              <button
                type="button"
                className="wx-agent-switch"
                data-on={tool.enabled}
                role="switch"
                aria-checked={tool.enabled}
                aria-label={tool.name}
                disabled={busy}
                onClick={() => toggle(tool, !tool.enabled)}
              >
                <span className="wx-agent-switch-dot" />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
