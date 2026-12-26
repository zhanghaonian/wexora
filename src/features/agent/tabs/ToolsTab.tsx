/**
 * 智能体页 · 工具标签页。
 *
 * `tool.list` 返回注册表里的全部工具（含已停用的），每条带 category /
 * approval / enabled；`tool.groups` 给出分组（组名 + 工具名），这里用它做
 * 分组筛选。选中某个工具后可以跑 `tool.dryRun`：只做入参校验、执行门禁与
 * 影响面分析（副作用 / 目标文件 / 变更预览 / 风险），不会真正执行工具。
 */

import React from 'react'
import { callRpc } from '@/features/chat/rpc-bridge'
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
import {
  defaultArgsExampleForSchema,
  parseCustomToolRunArgs,
  validateCustomToolDraft,
  type CustomToolDraftError,
  type CustomToolView,
} from './custom-tool-ui-utils'

export interface ToolsTabProps {
  host: AgentHost
  t: Translate
  sessionId?: string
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

function draftErrorMessage(reason: CustomToolDraftError, t: Translate): string {
  if (reason === 'invalidName') return t('customToolErrInvalidName')
  if (reason === 'invalidUrl') return t('customToolErrInvalidUrl')
  if (reason === 'invalidHeaders') return t('customToolErrInvalidHeaders')
  return t('customToolErrInvalidSchema')
}

/** T-10 自定义 HTTP 工具管理面板：列表 / 删除（含凭据清理）/ 门禁内试跑 + 完整字段创建表单。 */
function CustomToolForm(props: {
  host: AgentHost
  t: Translate
  onCreated: () => Promise<void>
  sessionId?: string
}): React.ReactNode {
  const { host, t, onCreated, sessionId } = props
  const [name, setName] = React.useState('')
  const [description, setDescription] = React.useState('')
  const [method, setMethod] = React.useState('POST')
  const [url, setUrl] = React.useState('')
  const [category, setCategory] = React.useState('')
  const [headersText, setHeadersText] = React.useState('')
  const [bodyTemplate, setBodyTemplate] = React.useState('{{args}}')
  const [inputSchemaText, setInputSchemaText] = React.useState('')
  const [customTools, setCustomTools] = React.useState<CustomToolView[]>([])
  const [confirmRemoveId, setConfirmRemoveId] = React.useState<string | null>(null)
  const [runForId, setRunForId] = React.useState<string | null>(null)
  const [runArgsText, setRunArgsText] = React.useState('{}')
  const [runResult, setRunResult] = React.useState<{ isError?: boolean; content?: string; error?: { code?: string } } | null>(null)
  const [running, setRunning] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [okMsg, setOkMsg] = React.useState('')

  const loadCustomTools = React.useCallback(async (): Promise<void> => {
    try {
      const res = (await callRpc('customTool.list', {})) as { tools?: CustomToolView[] }
      setCustomTools(Array.isArray(res?.tools) ? res.tools : [])
    } catch {
      /* 列表拉取失败不阻塞主工具表 */
    }
  }, [])

  React.useEffect(() => {
    void loadCustomTools()
  }, [loadCustomTools])

  const submit = (): void => {
    if (busy || name.trim().length === 0 || url.trim().length === 0) return
    const checked = validateCustomToolDraft({ name, url, headersText, inputSchemaText, bodyTemplate })
    if (!checked.ok) {
      setError(draftErrorMessage(checked.reason, t))
      setOkMsg('')
      return
    }
    const { value } = checked
    setBusy(true)
    setError('')
    setOkMsg('')
    void host
      .customToolCreate({
        name: value.name,
        method,
        url: url.trim(),
        ...(description.trim().length > 0 ? { description: description.trim() } : {}),
        ...(category.length > 0 ? { category } : {}),
        ...(Object.keys(value.headers).length > 0 ? { headers: value.headers } : {}),
        ...(value.bodyTemplate !== undefined && method !== 'GET' && method !== 'HEAD' ? { bodyTemplate: value.bodyTemplate } : {}),
        ...(value.inputSchema !== undefined ? { inputSchema: value.inputSchema } : {}),
      })
      .then(async (created) => {
        setOkMsg(t('customToolCreated', { name: created.name }))
        setName('')
        setDescription('')
        setUrl('')
        setHeadersText('')
        setBodyTemplate('{{args}}')
        setInputSchemaText('')
        await loadCustomTools()
        await onCreated()
      })
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const removeTool = async (item: CustomToolView): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await host.customToolRemove(item.id)
      setConfirmRemoveId(null)
      if (runForId === item.id) setRunForId(null)
      setOkMsg(t('customToolDeleted', { name: item.name }))
      await loadCustomTools()
      await onCreated()
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  const runTool = async (item: CustomToolView): Promise<void> => {
    const parsed = parseCustomToolRunArgs(runArgsText)
    if (!parsed.ok) {
      setError(t('customToolErrArgsJson'))
      return
    }
    setRunning(true)
    setError('')
    setRunResult(null)
    try {
      const res = (await callRpc('customTool.run', {
        id: item.id,
        args: parsed.args,
        ...(sessionId !== undefined ? { sessionId } : {}),
      })) as { isError?: boolean; content?: string; error?: { code?: string } }
      setRunResult(res)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="wx-agent-card" style={{ marginTop: 12, marginBottom: 12 }} data-custom-tools-panel="true">
      <div className="wx-agent-row" style={{ paddingTop: 0 }}>
        <div className="wx-agent-row-main">
          <span className="wx-agent-row-title">{t('customToolListTitle', { count: String(customTools.length) })}</span>
          <span className="wx-agent-row-meta">{t('customToolCategoryHint')}</span>
        </div>
      </div>
      {customTools.length === 0 ? (
        <Hint text={t('customToolListEmpty')} />
      ) : (
        <div style={{ border: '1px solid var(--wx-border-l2)', borderRadius: 10, padding: '0 12px' }}>
          {customTools.map((item) => (
            <div key={item.id} className="wx-agent-row" style={{ flexWrap: 'wrap' }} data-custom-tool-row={item.name}>
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">
                  {`${item.method} · ${item.name}`}
                  {item.category !== undefined ? `  [${item.category}]` : ''}
                </span>
                <span className="wx-agent-row-meta" style={{ whiteSpace: 'normal', wordBreak: 'break-all' }} title={item.url}>
                  {item.url}
                </span>
              </div>
              <AgentButton
                label={t('customToolRunBtn')}
                onClick={() => {
                  setRunForId(runForId === item.id ? null : item.id)
                  setConfirmRemoveId(null)
                  setRunResult(null)
                  setRunArgsText(defaultArgsExampleForSchema(item.inputSchema))
                }}
                disabled={busy}
              />
              {confirmRemoveId === item.id ? (
                <>
                  <AgentButton
                    label={t('customToolConfirmDelete')}
                    variant="danger"
                    onClick={() => void removeTool(item)}
                    disabled={busy}
                  />
                  <AgentButton label={t('customToolCancel')} onClick={() => setConfirmRemoveId(null)} disabled={busy} />
                </>
              ) : (
                <AgentButton
                  label={t('customToolDeleteBtn')}
                  variant="danger"
                  onClick={() => {
                    setConfirmRemoveId(item.id)
                    setRunForId(null)
                  }}
                  disabled={busy}
                />
              )}
              {runForId === item.id && (
                <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8, paddingBottom: 10 }} data-custom-tool-runbox={item.name}>
                  <Hint text={t('customToolRunArgsHint')} />
                  <textarea
                    className="wx-agent-field"
                    style={{ minHeight: 64, width: '100%', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 }}
                    value={runArgsText}
                    data-custom-tool-run-args="true"
                    onChange={(e) => setRunArgsText(e.target.value)}
                  />
                  <div className="wx-agent-toolbar">
                    <AgentButton label={t('customToolRunSubmit')} variant="primary" disabled={running} onClick={() => void runTool(item)} />
                  </div>
                  {runResult !== null && (
                    <pre
                      data-custom-tool-run-result="true"
                      data-is-error={runResult.isError === true ? 'true' : 'false'}
                      style={{ margin: 0, padding: 10, borderRadius: 8, background: 'var(--wx-bg-layer-1)', border: '1px solid var(--wx-border-l2)', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 180, overflow: 'auto' }}
                    >
                      {runResult.error?.code !== undefined ? `[${runResult.error.code}]\n` : ''}
                      {runResult.content ?? ''}
                    </pre>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div style={{ borderTop: '1px solid var(--wx-border-l2)', paddingTop: 12 }}>
        <div className="wx-agent-row-title">{t('customToolTitle')}</div>
      </div>
      <Hint text={t('customToolUrlTemplateHint')} />
      <div className="wx-agent-toolbar">
        <input className="wx-agent-input" style={{ minWidth: 230 }} data-custom-field="name" placeholder={t('customToolName')} value={name} onChange={(e) => setName(e.target.value)} />
        <select
          className="wx-agent-select"
          aria-label={t('customToolMethod')}
          data-custom-field="method"
          value={method}
          onChange={(e) => {
            setMethod(e.target.value)
            setCategory('')
          }}
        >
          {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <select
          className="wx-agent-select"
          aria-label={t('customToolCategory')}
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          <option value="">{t('customToolCategory')}: auto</option>
          <option value="network">network</option>
          <option value="write">write</option>
          <option value="read">read</option>
          <option value="exec">exec</option>
        </select>
      </div>
      <input className="wx-agent-input" style={{ width: '100%' }} placeholder={t('customToolDesc')} value={description} onChange={(e) => setDescription(e.target.value)} />
      <input className="wx-agent-input" style={{ width: '100%' }} placeholder={t('customToolUrl')} data-custom-field="url" value={url} onChange={(e) => setUrl(e.target.value)} />
      <textarea
        className="wx-agent-field"
        style={{ minHeight: 64, width: '100%' }}
        placeholder={t('customToolHeaders')}
        value={headersText}
        onChange={(e) => setHeadersText(e.target.value)}
      />
      {method !== 'GET' && method !== 'HEAD' && (
        <input
          className="wx-agent-input"
          style={{ width: '100%', fontFamily: 'ui-monospace, Consolas, monospace' }}
          placeholder={t('customToolBodyTemplate')}
          title={t('customToolBodyTemplate')}
          data-custom-field="bodyTemplate"
          value={bodyTemplate}
          onChange={(e) => setBodyTemplate(e.target.value)}
        />
      )}
      <textarea
        className="wx-agent-field"
        style={{ minHeight: 64, width: '100%', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 }}
        placeholder={t('customToolSchemaLabel')}
        title={t('customToolSchemaLabel')}
        value={inputSchemaText}
        onChange={(e) => setInputSchemaText(e.target.value)}
      />
      <div className="wx-agent-toolbar">
        <AgentButton label={t('customToolCreateBtn')} variant="primary" disabled={busy || name.trim().length === 0 || url.trim().length === 0} onClick={submit} />
        {okMsg.length > 0 && <span className="wx-agent-row-meta" style={{ color: 'var(--wx-success)' }} data-custom-tool-notice="true">{okMsg}</span>}
      </div>
      <ErrorText text={error} />
    </div>
  )
}

export function ToolsTab(props: ToolsTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [tools, setTools] = React.useState<ToolView[]>([])
  const [groups, setGroups] = React.useState<ToolGroup[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [group, setGroup] = React.useState('')
  const [dryRunTool, setDryRunTool] = React.useState<ToolView | undefined>(undefined)
  const [showCustom, setShowCustom] = React.useState(false)
  const [tokenTop, setTokenTop] = React.useState<Array<{ name: string; calls: number; totalTokens: number; avgTokens: number; maxTokens: number }>>([])

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const [list, groupList, tokens] = await Promise.all([host.toolList(), host.toolGroups(), host.toolTokenUsage(10)])
      setTools(list)
      setGroups(groupList)
      setTokenTop(tokens)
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
    if (group.length > 0 && (tool.group ?? tool.category) !== group) return false
    if (filter.length === 0) return true
    return tool.name.toLowerCase().includes(filter) || tool.description.toLowerCase().includes(filter)
  })

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head wx-agent-section-head--start">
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
        <AgentButton label={t('customToolToggle')} onClick={() => setShowCustom(!showCustom)} />
      </div>

      {showCustom && <CustomToolForm host={host} t={t} onCreated={load} {...(sessionId === undefined ? {} : { sessionId })} />}

      {tokenTop.length > 0 && (
        <div className="wx-agent-card" style={{ marginBottom: 12 }}>
          <div className="wx-agent-row">
            <div className="wx-agent-row-main">
              <span className="wx-agent-row-title">{t('toolTokenTopTitle')}</span>
              <span className="wx-agent-row-meta">{t('toolTokenTopHint')}</span>
            </div>
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                <th style={{ textAlign: 'left' }}>{t('toolTokenColTool')}</th>
                <th style={{ textAlign: 'right' }}>{t('toolTokenColCalls')}</th>
                <th style={{ textAlign: 'right' }}>{t('toolTokenColTotal')}</th>
                <th style={{ textAlign: 'right' }}>{t('toolTokenColAvg')}</th>
                <th style={{ textAlign: 'right' }}>{t('toolTokenColMax')}</th>
              </tr>
            </thead>
            <tbody>
              {tokenTop.map((row) => (
                <tr key={row.name}>
                  <td>{row.name}</td>
                  <td style={{ textAlign: 'right' }}>{row.calls}</td>
                  <td style={{ textAlign: 'right' }}>{row.totalTokens.toLocaleString()}</td>
                  <td style={{ textAlign: 'right' }}>{row.avgTokens.toLocaleString()}</td>
                  <td style={{ textAlign: 'right' }}>{row.maxTokens.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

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
              {tool.group !== undefined && tool.group !== tool.category ? <StatusChip label={tool.group} color="var(--wx-label-tertiary)" /> : null}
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
