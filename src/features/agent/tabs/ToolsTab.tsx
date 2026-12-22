/**
 * 智能体页 · 工具标签页。
 *
 * `tool.list` 返回注册表里的全部工具（含已停用的），每条带 category /
 * approval / enabled；`tool.groups` 给出分组（组名 + 工具名），这里用它做
 * 分组筛选。选中某个工具后可以跑 `tool.dryRun`：只做入参校验、执行门禁与
 * 影响面分析（副作用 / 目标文件 / 变更预览 / 风险），不会真正执行工具。
 */

import React from 'react'
import type { AgentHost, ToolDryRunResult, ToolGroup, ToolView } from '../host'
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

/** 预检面板：入参 JSON 编辑 + 结果展示。 */
function DryRunPanel(props: {
  host: AgentHost
  t: Translate
  tool: ToolView
  onClose: () => void
}): React.ReactNode {
  const { host, t, tool, onClose } = props
  const [argsText, setArgsText] = React.useState('{}')
  const [result, setResult] = React.useState<ToolDryRunResult | undefined>(undefined)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const run = (): void => {
    if (busy) return
    let args: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(argsText.length === 0 ? '{}' : argsText)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setError(t('toolDryRunInvalidJson'))
        return
      }
      args = parsed as Record<string, unknown>
    } catch {
      setError(t('toolDryRunInvalidJson'))
      return
    }
    setBusy(true)
    setError('')
    void host
      .toolDryRun(tool.name, args)
      .then((value) => setResult(value))
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="wx-agent-card" style={{ marginTop: 12 }}>
      <div className="wx-agent-row">
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('toolDryRunTitle', { tool: tool.name })}</span>
          <span className="wx-agent-row-meta">{t('toolDryRunHint')}</span>
        </div>
        <AgentButton label={t('close')} onClick={onClose} />
      </div>

      <label className="wx-agent-row-meta">{t('toolDryRunArgs')}</label>
      <textarea
        className="wx-agent-field wx-agent-workflow-editor"
        style={{ minHeight: 120 }}
        value={argsText}
        onChange={(event) => setArgsText(event.target.value)}
        spellCheck={false}
      />
      <div className="wx-agent-toolbar">
        <AgentButton label={t('toolDryRunRun')} variant="primary" disabled={busy} onClick={run} />
      </div>

      <ErrorText text={error} />

      {result !== undefined && (
        <div className="wx-agent-toolbar" style={{ alignItems: 'flex-start' }}>
          <StatusChip
            label={result.valid ? t('toolDryRunValid') : t('toolDryRunInvalid')}
            color={result.valid ? 'var(--wx-success)' : 'var(--wx-error)'}
          />
          <StatusChip
            label={`${t('toolDryRunGate')}: ${result.gate.ok ? t('toolDryRunGatePass') : t('toolDryRunGateBlock')}`}
            color={result.gate.ok ? 'var(--wx-success)' : 'var(--wx-error)'}
          />
          {result.risk !== undefined && (
            <StatusChip
              label={`${t('toolDryRunRisk')}: ${result.risk.risk}`}
              color="var(--wx-state-business-primary)"
            />
          )}
        </div>
      )}

      {result !== undefined && (
        <>
          <div className="wx-agent-row-meta">
            {`${t('toolDryRunEffects')}: ${
              result.effects.length === 0 ? t('toolDryRunNoEffects') : result.effects.join(' · ')
            }`}
          </div>
          {result.target !== undefined && (
            <div className="wx-agent-row-meta">{`${t('toolDryRunTarget')}: ${result.target}`}</div>
          )}
          {result.error !== undefined && result.error.length > 0 && <ErrorText text={result.error} />}
          {result.diff !== undefined && result.diff.length > 0 && (
            <details className="wx-agent-approval-args">
              <summary>{t('toolDryRunDiff')}</summary>
              <pre>{result.diff}</pre>
            </details>
          )}
          {result.risk !== undefined && (
            <div className="wx-agent-row-meta">{`${t('toolDryRunRisk')}: ${result.risk.reason}`}</div>
          )}
        </>
      )}
    </div>
  )
}

export function ToolsTab(props: ToolsTabProps): React.ReactNode {
  const { host, t } = props
  const [tools, setTools] = React.useState<ToolView[]>([])
  const [groups, setGroups] = React.useState<ToolGroup[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [group, setGroup] = React.useState('')
  const [dryRunTool, setDryRunTool] = React.useState<ToolView | undefined>(undefined)

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const [list, groupList] = await Promise.all([host.toolList(), host.toolGroups()])
      setTools(list)
      setGroups(groupList)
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
  const visible = tools.filter((tool) => {
    if (group.length > 0 && tool.category !== group) return false
    if (filter.length === 0) return true
    return tool.name.toLowerCase().includes(filter) || tool.description.toLowerCase().includes(filter)
  })

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <input
          className="wx-agent-search"
          placeholder={t('toolSearch')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select
          className="wx-agent-select"
          value={group}
          onChange={(event) => setGroup(event.target.value)}
        >
          <option value="">{t('toolGroupAll')}</option>
          {groups.map((item) => (
            <option key={item.group} value={item.group}>
              {`${item.group} · ${t('toolGroupCount', { count: String(item.count) })}`}
            </option>
          ))}
        </select>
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
              <AgentButton
                label={t('toolDryRun')}
                disabled={busy}
                onClick={() => setDryRunTool(dryRunTool?.name === tool.name ? undefined : tool)}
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

      {dryRunTool !== undefined && (
        <DryRunPanel
          host={host}
          t={t}
          tool={dryRunTool}
          onClose={() => setDryRunTool(undefined)}
        />
      )}
    </section>
  )
}
