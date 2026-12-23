/**
 * 智能体页 · 工具权限标签页。
 *
 * `toolPermission.list` 返回全部已知工具的四档档位（default / allow / ask /
 * deny）。`set` 写覆盖并落盘，`reset` 恢复内置默认。这里按工具逐行给下拉框。
 */

import React from 'react'
import type {
  AgentHost,
  PermissionRule,
  PermissionTemplateId,
  ToolPermissionMode,
  ToolPermissionView,
} from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  permissionModeLabel,
  type Translate,
} from './shared'

export interface PermissionsTabProps {
  host: AgentHost
  t: Translate
}

const MODES: ToolPermissionMode[] = ['default', 'allow', 'ask', 'deny']

/** 模板 id → 文案 key。 */
const TEMPLATE_LABEL_KEY: Record<PermissionTemplateId, 'permissionTemplateDev' | 'permissionTemplateOffice' | 'permissionTemplateReadonly' | 'permissionTemplateAudit'> = {
  dev: 'permissionTemplateDev',
  office: 'permissionTemplateOffice',
  readonly: 'permissionTemplateReadonly',
  audit: 'permissionTemplateAudit',
}

export function PermissionsTab(props: PermissionsTabProps): React.ReactNode {
  const { host, t } = props
  const [rows, setRows] = React.useState<ToolPermissionView[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const [templates, setTemplates] = React.useState<PermissionTemplateId[]>([])
  const [rules, setRules] = React.useState<PermissionRule[]>([])
  const [ruleForm, setRuleForm] = React.useState({
    tool: '',
    effect: 'deny' as PermissionRule['effect'],
    pattern: '',
    field: '' as '' | NonNullable<PermissionRule['field']>,
    reason: '',
  })

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const [list, ruleList, templateList] = await Promise.all([
        host.permissionList(),
        host.permissionListRules(),
        host.permissionTemplates(),
      ])
      setRows(list)
      setRules(ruleList)
      setTemplates(templateList)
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

  const run = React.useCallback(async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      await load()
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }, [busy, load, t])

  const setMode = (name: string, mode: ToolPermissionMode): void => {
    void run(async () => {
      await host.permissionSet(name, mode)
    })
  }

  const reset = (name: string): void => {
    void run(async () => {
      await host.permissionReset(name)
    })
  }

  const applyTemplate = (template: PermissionTemplateId): void => {
    setNotice('')
    void run(async () => {
      const result = await host.permissionApplyTemplate(template)
      setNotice(t('permissionTemplateApplied', { template, count: String(result.applied) }))
    })
  }

  const addRule = (): void => {
    const tool = ruleForm.tool.trim()
    const pattern = ruleForm.pattern.trim()
    if (tool.length === 0 || pattern.length === 0) {
      setError(t('ruleInvalid'))
      return
    }
    void run(async () => {
      await host.permissionSetRule({
        tool,
        effect: ruleForm.effect,
        pattern,
        ...(ruleForm.field === '' ? {} : { field: ruleForm.field }),
        ...(ruleForm.reason.trim().length === 0 ? {} : { reason: ruleForm.reason.trim() }),
      })
      setRuleForm({ tool: '', effect: 'deny', pattern: '', field: '', reason: '' })
    })
  }

  const removeRule = (id: string): void => {
    void run(async () => {
      await host.permissionRemoveRule(id)
    })
  }

  const filter = query.trim().toLowerCase()
  const visible = rows.filter((row) =>
    filter.length === 0
    || row.name.toLowerCase().includes(filter)
    || row.category.toLowerCase().includes(filter),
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
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      {templates.length > 0 && (
        <>
          <div className="wx-agent-section-head">
            <Hint text={t('permissionTemplatesHint')} />
          </div>
          <div className="wx-agent-card">
            {templates.map((template) => (
              <div key={template} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">{t(TEMPLATE_LABEL_KEY[template])}</span>
                  <span className="wx-agent-row-meta">{template}</span>
                </div>
                <AgentButton
                  label={t('permissionTemplateApply')}
                  disabled={busy}
                  onClick={() => applyTemplate(template)}
                />
              </div>
            ))}
          </div>
        </>
      )}

      {visible.length === 0 ? (
        loading
          ? <Hint text={t('loading')} />
          : <EmptyState text={rows.length === 0 ? t('toolsEmpty') : t('permissionNoMatch')} />
      ) : (
        <div className="wx-agent-card">
          {visible.map((row) => (
            <div key={row.name} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{row.name}</span>
                <span className="wx-agent-row-meta">
                  {row.category}
                  {row.overridden ? ` · ${t('permissionOverridden')}` : ''}
                  {row.granted ? ` · ${t('permissionGranted')}` : ''}
                  {row.reason.length > 0 ? ` · ${t('toolReason')}: ${row.reason}` : ''}
                </span>
              </div>
              <StatusChip
                label={row.approval === 'always' ? t('toolApprovalAlways') : t('toolApprovalNever')}
                color={row.approval === 'always' ? 'var(--wx-state-business-primary)' : 'var(--wx-label-tertiary)'}
              />
              <select
                className="wx-agent-select"
                value={row.overridden ? modeOf(row) : 'default'}
                disabled={busy}
                onChange={(event) => setMode(row.name, event.target.value as ToolPermissionMode)}
              >
                {MODES.map((mode) => (
                  <option key={mode} value={mode}>{permissionModeLabel(t, mode)}</option>
                ))}
              </select>
              <AgentButton label={t('permissionReset')} disabled={busy || !row.overridden} onClick={() => reset(row.name)} />
            </div>
          ))}
        </div>
      )}

      <div className="wx-agent-section-head" style={{ marginTop: 18 }}>
        <Hint text={t('permissionRulesHint')} />
      </div>
      <div className="wx-agent-card">
        <div className="wx-agent-rule-form">
          <input
            className="wx-agent-input"
            placeholder={t('ruleTool')}
            value={ruleForm.tool}
            onChange={(event) => setRuleForm((current) => ({ ...current, tool: event.target.value }))}
          />
          <select
            className="wx-agent-select"
            value={ruleForm.effect}
            onChange={(event) => setRuleForm((current) => ({ ...current, effect: event.target.value as PermissionRule['effect'] }))}
          >
            <option value="allow">{t('ruleAllow')}</option>
            <option value="ask">{t('ruleAsk')}</option>
            <option value="deny">{t('ruleDeny')}</option>
          </select>
          <input
            className="wx-agent-input"
            placeholder={t('rulePattern')}
            value={ruleForm.pattern}
            onChange={(event) => setRuleForm((current) => ({ ...current, pattern: event.target.value }))}
          />
          <select
            className="wx-agent-select"
            value={ruleForm.field}
            onChange={(event) => setRuleForm((current) => ({ ...current, field: event.target.value as typeof current.field }))}
          >
            <option value="">{t('ruleFieldAuto')}</option>
            <option value="command">command</option>
            <option value="commandName">commandName</option>
            <option value="flag">flag</option>
            <option value="path">path</option>
            <option value="pathPrefix">pathPrefix</option>
            <option value="url">url</option>
            <option value="urlHost">urlHost</option>
            <option value="query">query</option>
            <option value="any">any</option>
          </select>
          <input
            className="wx-agent-input"
            placeholder={t('ruleReason')}
            value={ruleForm.reason}
            onChange={(event) => setRuleForm((current) => ({ ...current, reason: event.target.value }))}
          />
          <AgentButton label={t('ruleAdd')} disabled={busy} onClick={addRule} />
        </div>

        {rules.length === 0 ? (
          <EmptyState text={t('ruleEmpty')} />
        ) : (
          rules.map((rule) => (
            <div key={rule.id} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">
                  {rule.tool} · {rule.effect} · {rule.pattern}
                </span>
                <span className="wx-agent-row-meta">
                  {rule.field !== undefined ? `${rule.field} · ` : ''}
                  {rule.reason !== undefined && rule.reason.length > 0 ? `${t('ruleReason')}: ${rule.reason}` : ''}
                </span>
              </div>
              <StatusChip
                label={rule.effect}
                color={
                  rule.effect === 'deny'
                    ? 'var(--wx-error)'
                    : rule.effect === 'ask'
                      ? 'var(--wx-state-business-primary)'
                      : 'var(--wx-success)'
                }
              />
              <AgentButton label={t('ruleRemove')} variant="danger" disabled={busy} onClick={() => removeRule(rule.id)} />
            </div>
          ))
        )}
      </div>
    </section>
  )
}

/** 覆盖档位从 `enabled` / `approval` 反推（后端视图不直接给 mode）。 */
function modeOf(row: ToolPermissionView): ToolPermissionMode {
  if (!row.enabled) return 'deny'
  return row.approval === 'always' ? 'ask' : 'allow'
}
