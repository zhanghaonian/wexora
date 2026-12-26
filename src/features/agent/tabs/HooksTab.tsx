/**
 * 生命周期钩子（PreToolUse / PostToolUse）管理标签页：
 * - 全局总开关（`wexora-hooks.enabled`，默认关闭，settings.mutate 立即生效）；
 * - 项目（`<root>/.wexora/hooks.json`）与用户全局（`~/.wexora/hooks.json`）双作用域编辑；
 * - 单条命令试跑（`hooks.test`）与最近执行审计（进程内最近 80 条，4s 静默刷新不覆盖编辑草稿）。
 */
import React from 'react'
import { callRpc } from '@/features/chat/rpc-bridge'
import { useT } from '@/features/i18n-bridge'
import { AGENT_NS } from '../locales'
import { AGENT_CSS, AgentButton, ErrorText, Hint } from './shared'
import {
  cloneHookRules,
  createEmptyHookRule,
  formatAuditClock,
  normalizeTimeoutInput,
  sampleHookRules,
  type HookAuditEntry,
  type HookEvent,
  type HookRule,
  type HookScope,
  type HookTestResult,
  type HooksSnapshot,
} from './hooks-ui-utils'

const HOOKS_CSS = `
.wx-hooks-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;margin-top:16px}
.wx-hooks-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.wx-hooks-title{font-size:15px;line-height:22px;font-weight:600;margin:0;color:var(--wx-label-primary)}
.wx-hooks-sub{font-size:12.5px;line-height:19px;color:var(--wx-label-tertiary);margin:2px 0 0}
.wx-hooks-cwd-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.wx-hooks-cwd-row input{flex:1;min-width:220px}
.wx-hooks-scope-tabs{display:flex;gap:6px;flex-wrap:wrap}
.wx-hooks-scope-btn{padding:5px 12px;border-radius:999px;border:1px solid var(--wx-border-l2);background:transparent;
  color:var(--wx-label-secondary);font:inherit;font-size:12.5px;cursor:pointer}
.wx-hooks-scope-btn[data-active="true"]{background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  border-color:var(--wx-state-business-primary,#4176e6);font-weight:600}
.wx-hooks-rule{border:1px solid var(--wx-border-l2);border-radius:10px;background:var(--wx-bg-layer-1);padding:10px 12px;
  display:flex;flex-direction:column;gap:8px}
.wx-hooks-rule-top{display:grid;grid-template-columns:auto 150px minmax(100px,0.7fr) minmax(140px,1fr) auto;gap:8px;align-items:center}
.wx-hooks-rule-bottom{display:grid;grid-template-columns:minmax(0,1fr) 160px auto auto;gap:8px;align-items:center}
@media (max-width:920px){.wx-hooks-rule-top{grid-template-columns:1fr 1fr}.wx-hooks-rule-bottom{grid-template-columns:1fr 150px}}
.wx-hooks-mini-label{font-size:11px;color:var(--wx-label-tertiary);display:flex;align-items:center;gap:5px;white-space:nowrap}
.wx-hooks-input{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
.wx-hooks-pre{margin:0;padding:10px 12px;border-radius:8px;background:var(--wx-bg-layer-1);border:1px solid var(--wx-border-l2);
  font:11.5px/1.6 ui-monospace,Consolas,monospace;color:var(--wx-label-secondary);white-space:pre-wrap;word-break:break-word;
  max-height:220px;overflow:auto}
.wx-hooks-audit-row{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:12px;border-bottom:1px solid var(--wx-border-l2);min-width:0}
.wx-hooks-audit-row:last-child{border-bottom:0}
.wx-hooks-badge{font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;background:var(--wx-bg-layer-1);color:var(--wx-label-secondary);white-space:nowrap}
.wx-hooks-badge[data-tone="block"]{background:rgba(239,68,68,.14);color:#dc2626}
.wx-hooks-badge[data-tone="ok"]{background:rgba(34,197,94,.14);color:#16a34a}
.wx-hooks-badge[data-tone="warn"]{background:rgba(245,158,11,.16);color:#b45309}
.wx-hooks-mono{font-family:ui-monospace,Consolas,monospace;font-size:11.5px}
.wx-hooks-switch-label{display:inline-flex;align-items:center;gap:10px;font-size:13px;color:var(--wx-label-primary)}
`

function outcomeTone(outcome: HookAuditEntry['outcome']): string {
  if (outcome === 'block') return 'block'
  if (outcome === 'allow') return 'ok'
  return 'warn'
}

function outcomeLabelKey(outcome: HookAuditEntry['outcome']): 'hooksOutcomeAllow' | 'hooksOutcomeBlock' | 'hooksOutcomeError' | 'hooksOutcomeTimeout' | 'hooksOutcomeSkip' {
  if (outcome === 'block') return 'hooksOutcomeBlock'
  if (outcome === 'allow') return 'hooksOutcomeAllow'
  if (outcome === 'error') return 'hooksOutcomeError'
  if (outcome === 'timeout') return 'hooksOutcomeTimeout'
  return 'hooksOutcomeSkip'
}

export function HooksTab(props: { sessionId?: string; workspaceId?: string }): React.ReactNode {
  const t = useT(AGENT_NS)
  const [snapshot, setSnapshot] = React.useState<HooksSnapshot | null>(null)
  const [globalEnabled, setGlobalEnabled] = React.useState(false)
  const [cwdInput, setCwdInput] = React.useState('')
  const [scope, setScope] = React.useState<HookScope>('project')
  const [drafts, setDrafts] = React.useState<HookRule[]>([])
  const [dirty, setDirty] = React.useState(false)
  const [audit, setAudit] = React.useState<HookAuditEntry[]>([])
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const [testCommand, setTestCommand] = React.useState('')
  const [testEvent, setTestEvent] = React.useState<HookEvent>('PreToolUse')
  const [testTimeout, setTestTimeout] = React.useState(5000)
  const [testResult, setTestResult] = React.useState<HookTestResult | null>(null)
  const [testing, setTesting] = React.useState(false)

  const readGlobalEnabled = React.useCallback(async (): Promise<boolean> => {
    try {
      const desc = (await callRpc('settings.describe', {})) as {
        namespaces?: Array<{ ns?: string; value?: unknown }>
      }
      const entry = desc.namespaces?.find((n) => n.ns === 'wexora-hooks')
      const val = (entry?.value ?? {}) as { enabled?: unknown }
      return val.enabled === true
    } catch {
      return false
    }
  }, [])

  const applySnapshotToEditor = React.useCallback((snap: HooksSnapshot, targetScope: HookScope, enabledFlag: boolean) => {
    setSnapshot(snap)
    setGlobalEnabled(enabledFlag || snap.globalEnabled)
    setAudit(snap.audit)
    if (snap.cwd.length > 0) setCwdInput(snap.cwd)
    setDrafts(cloneHookRules(targetScope === 'project' ? snap.projectHooks : snap.userHooks))
    setDirty(false)
    const parseErr = targetScope === 'project' ? snap.projectError : snap.userError
    if (parseErr !== undefined) setError(`${t('hooksParseErrorPrefix')}${parseErr}`)
  }, [t])

  const loadAll = React.useCallback(
    async (opts?: { cwd?: string; silent?: boolean }) => {
      if (!opts?.silent) setLoading(true)
      try {
        const enabled = await readGlobalEnabled()
        const payload: Record<string, unknown> = {}
        if (opts?.cwd !== undefined && opts.cwd.trim().length > 0) payload.cwd = opts.cwd.trim()
        else if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
        else if (props.sessionId !== undefined && props.sessionId.length > 0) payload.sessionId = props.sessionId
        const snap = (await callRpc('hooks.get', payload)) as HooksSnapshot
        applySnapshotToEditor(snap, scope, enabled)
        setError('')
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (!opts?.silent) setLoading(false)
      }
    },
    [applySnapshotToEditor, cwdInput, props.sessionId, readGlobalEnabled, scope],
  )

  // 初次挂载或会话切换时加载一次（不把 cwdInput 放进依赖避免输入时重刷）
  React.useEffect(() => {
    void loadAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId])

  // 审计 4s 静默刷新：只更新 audit 列表，绝不覆盖正在编辑的 drafts
  React.useEffect(() => {
    const timer = setInterval(() => {
      const payload: Record<string, unknown> = {}
      if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
      void callRpc('hooks.get', payload)
        .then((res) => {
          const snap = res as HooksSnapshot
          setAudit(snap.audit)
        })
        .catch(() => {})
    }, 4000)
    return () => clearInterval(timer)
  }, [cwdInput])

  const toggleGlobal = async (next: boolean): Promise<void> => {
    setBusy(true)
    try {
      await callRpc('settings.mutate', {
        ns: 'wexora-hooks',
        ops: [{ op: 'set', path: ['enabled'], value: next }],
      })
      setGlobalEnabled(next)
      setNotice(t('hooksGlobalUpdated'))
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const switchScope = (next: HookScope): void => {
    if (next === scope) return
    if (dirty && typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(t('hooksDiscardConfirm'))) return
    }
    setScope(next)
    if (snapshot !== null) {
      setDrafts(cloneHookRules(next === 'project' ? snapshot.projectHooks : snapshot.userHooks))
      setDirty(false)
      setError('')
    }
  }

  const updateDraft = (index: number, patch: Partial<HookRule>): void => {
    setDrafts((prev) => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)))
    setDirty(true)
    setNotice('')
  }

  const saveScope = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const payload: Record<string, unknown> = { scope, hooks: drafts }
      if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
      if (props.sessionId !== undefined) payload.sessionId = props.sessionId
      const res = (await callRpc('hooks.save', payload)) as { file: string }
      setNotice(`${t('hooksSaved')} ${res.file}`)
      const enabled = await readGlobalEnabled()
      const getPayload: Record<string, unknown> = {}
      if (cwdInput.trim().length > 0) getPayload.cwd = cwdInput.trim()
      const snap = (await callRpc('hooks.get', getPayload)) as HooksSnapshot
      applySnapshotToEditor(snap, scope, enabled)
      setNotice(`${t('hooksSaved')} ${res.file}`)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const runTest = async (command: string, timeoutMs: number, event: HookEvent): Promise<void> => {
    setTestCommand(command)
    setTestTimeout(timeoutMs)
    setTestEvent(event)
    setTesting(true)
    setError('')
    try {
      const payload: Record<string, unknown> = { command, timeoutMs, event }
      if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
      const res = (await callRpc('hooks.test', payload)) as HookTestResult
      setTestResult(res)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setTesting(false)
    }
  }

  const scopePath = scope === 'project' ? snapshot?.projectFile ?? (cwdInput ? `${cwdInput.replace(/[\\/]+$/, '')}/.wexora/hooks.json` : '.wexora/hooks.json') : snapshot?.userFile ?? ''

  return (
    <div className="wx-hooks-tab" data-hooks-tab="root">
      <style>{AGENT_CSS}{HOOKS_CSS}</style>
      <div className="wx-agent-hint" style={{ marginTop: 12 }}>
        {t('hooksPageIntro')}
      </div>

      <div className="wx-hooks-grid">
        {/* 全局开关与安全边界 */}
        <section className="wx-agent-card" data-hooks-card="global">
          <div className="wx-hooks-head-row">
            <div>
              <h3 className="wx-hooks-title">{t('hooksGlobalTitle')}</h3>
              <p className="wx-hooks-sub">{t('hooksGlobalDesc')}</p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <span className="wx-hooks-switch-label">
                {globalEnabled ? t('hooksGlobalOn') : t('hooksGlobalOff')}
              </span>
              <button
                type="button"
                className="wx-agent-switch"
                data-on={globalEnabled ? 'true' : 'false'}
                aria-pressed={globalEnabled}
                aria-label={t('hooksGlobalTitle')}
                data-hooks-global-switch="true"
                disabled={busy}
                onClick={() => void toggleGlobal(!globalEnabled)}
              >
                <span className="wx-agent-switch-dot" />
              </button>
            </div>
          </div>
          <Hint text={t('hooksSafetyHint')} />
          <div className="wx-hooks-cwd-row">
            <input
              className="wx-agent-field"
              value={cwdInput}
              placeholder={t('hooksCwdPlaceholder')}
              data-hooks-cwd-input="true"
              onChange={(e) => setCwdInput(e.target.value)}
            />
            <AgentButton label={t('hooksLoadDir')} onClick={() => void loadAll({ cwd: cwdInput })} disabled={busy || loading} />
            <AgentButton label={t('hooksRefresh')} onClick={() => void loadAll()} disabled={busy || loading} />
          </div>
          {notice.length > 0 ? <p className="wx-agent-notice">{notice}</p> : null}
          <ErrorText text={error} />
          {(snapshot?.userError !== undefined || snapshot?.projectError !== undefined) && !error ? (
            <ErrorText text={snapshot.userError ?? snapshot.projectError ?? ''} />
          ) : null}
        </section>

        {/* 规则编辑 */}
        <section className="wx-agent-card" data-hooks-card="rules">
          <div className="wx-hooks-head-row">
            <div className="wx-hooks-scope-tabs">
              <button
                type="button"
                className="wx-hooks-scope-btn"
                data-active={scope === 'project' ? 'true' : 'false'}
                data-hooks-scope="project"
                onClick={() => switchScope('project')}
              >
                {t('hooksScopeProject')}
              </button>
              <button
                type="button"
                className="wx-hooks-scope-btn"
                data-active={scope === 'user' ? 'true' : 'false'}
                data-hooks-scope="user"
                onClick={() => switchScope('user')}
              >
                {t('hooksScopeUser')}
              </button>
            </div>
            <div className="wx-agent-toolbar">
              <AgentButton
                label={t('hooksAddRule')}
                onClick={() => {
                  setDrafts((prev) => [...prev, createEmptyHookRule(scope === 'project' ? 'PreToolUse' : 'PostToolUse')])
                  setDirty(true)
                }}
              />
              <AgentButton
                label={t('hooksFillSample')}
                onClick={() => {
                  setDrafts(sampleHookRules())
                  setDirty(true)
                }}
              />
              <button
                type="button"
                className="wx-agent-btn wx-agent-btn-primary"
                data-hooks-save="true"
                disabled={busy || loading}
                onClick={() => void saveScope()}
              >
                {t('hooksSaveScope')}
              </button>
            </div>
          </div>
          <Hint text={t('hooksScopeHint')} />
          {scopePath.length > 0 ? (
            <div className="wx-hooks-mini-label">
              {t('hooksTargetFileLabel')}: <span className="wx-hooks-mono">{scopePath}</span>
            </div>
          ) : null}
          {loading ? <Hint text={t('hooksLoading')} /> : null}
          {!loading && drafts.length === 0 ? (
            <div className="wx-agent-empty">{t('hooksEmpty')}</div>
          ) : null}
          {drafts.map((rule, index) => (
            <div className="wx-hooks-rule" key={rule.id || `idx-${index}`} data-hooks-rule-index={index}>
              <div className="wx-hooks-rule-top">
                <label className="wx-hooks-mini-label" style={{ cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={rule.enabled}
                    data-hooks-field="enabled"
                    onChange={(e) => updateDraft(index, { enabled: e.target.checked })}
                  />
                  {t('hooksColEnabled')}
                </label>
                <select
                  className="wx-agent-select"
                  value={rule.event}
                  data-hooks-field="event"
                  onChange={(e) => updateDraft(index, { event: e.target.value as HookEvent })}
                >
                  <option value="PreToolUse">PreToolUse</option>
                  <option value="PostToolUse">PostToolUse</option>
                </select>
                <input
                  className="wx-agent-input"
                  value={rule.id}
                  placeholder="id"
                  title={t('hooksColId')}
                  data-hooks-field="id"
                  onChange={(e) => updateDraft(index, { id: e.target.value })}
                />
                <input
                  className="wx-agent-input"
                  value={rule.matcher}
                  placeholder={t('hooksMatcherPlaceholder')}
                  title={t('hooksColMatcher')}
                  data-hooks-field="matcher"
                  onChange={(e) => updateDraft(index, { matcher: e.target.value })}
                />
                <button
                  type="button"
                  className="wx-agent-btn wx-agent-btn-danger"
                  data-hooks-remove="true"
                  onClick={() => {
                    setDrafts((prev) => prev.filter((_, i) => i !== index))
                    setDirty(true)
                  }}
                >
                  {t('hooksRemoveRow')}
                </button>
              </div>
              <div className="wx-hooks-rule-bottom">
                <input
                  className="wx-agent-input wx-hooks-input"
                  value={rule.command}
                  placeholder={t('hooksCommandPlaceholder')}
                  data-hooks-field="command"
                  onChange={(e) => updateDraft(index, { command: e.target.value })}
                />
                <label className="wx-hooks-mini-label">
                  {t('hooksColTimeout')}
                  <input
                    type="number"
                    min={500}
                    max={30000}
                    step={500}
                    className="wx-agent-input"
                    style={{ width: 78 }}
                    value={rule.timeoutMs}
                    data-hooks-field="timeoutMs"
                    onChange={(e) => updateDraft(index, { timeoutMs: normalizeTimeoutInput(e.target.value) })}
                  />
                </label>
                <span />
                <AgentButton
                  label={t('hooksTestRow')}
                  onClick={() => void runTest(rule.command, rule.timeoutMs, rule.event)}
                  disabled={testing || rule.command.trim().length === 0}
                />
              </div>
            </div>
          ))}
        </section>

        {/* 命令试跑 */}
        <section className="wx-agent-card" data-hooks-card="test">
          <h3 className="wx-hooks-title">{t('hooksTestTitle')}</h3>
          <Hint text={t('hooksTestHint')} />
          <div className="wx-hooks-cwd-row">
            <select
              className="wx-agent-select"
              value={testEvent}
              data-hooks-test-event="true"
              onChange={(e) => setTestEvent(e.target.value as HookEvent)}
            >
              <option value="PreToolUse">PreToolUse</option>
              <option value="PostToolUse">PostToolUse</option>
            </select>
            <input
              className="wx-agent-field wx-hooks-input"
              value={testCommand}
              placeholder={t('hooksTestCommandPlaceholder')}
              data-hooks-test-command="true"
              onChange={(e) => setTestCommand(e.target.value)}
            />
            <button
              type="button"
              className="wx-agent-btn"
              data-hooks-test-run="true"
              disabled={testing || testCommand.trim().length === 0}
              onClick={() => void runTest(testCommand, testTimeout, testEvent)}
            >
              {testing ? t('hooksTestRunning') : t('hooksTestRun')}
            </button>
          </div>
          {testResult !== null ? (
            <div className="wx-hooks-pre" data-hooks-test-result="true" data-block={testResult.block ? 'true' : 'false'}>
              <div>
                <strong>{testResult.block ? t('hooksTestBlocked') : t('hooksTestAllowed')}</strong>
                {'  ·  '}
                {t('hooksTestExit')} {testResult.exitCode ?? 'null'}
                {'  ·  '}
                {t('hooksTestDuration')} {testResult.durationMs}ms
                {testResult.timedOut ? `  ·  ${t('hooksTestTimeoutTag')}` : ''}
              </div>
              {testResult.reason !== undefined && testResult.reason.length > 0 ? <div>{testResult.reason}</div> : null}
              {testResult.stdout.trim().length > 0 ? <div>{`\n[stdout]\n${testResult.stdout}`}</div> : null}
              {testResult.stderr.trim().length > 0 ? <div>{`\n[stderr]\n${testResult.stderr}`}</div> : null}
            </div>
          ) : null}
        </section>

        {/* 最近执行审计 */}
        <section className="wx-agent-card" data-hooks-card="audit">
          <div className="wx-hooks-head-row">
            <h3 className="wx-hooks-title">{t('hooksAuditTitle')}</h3>
            <AgentButton label={t('hooksRefresh')} onClick={() => void loadAll({ silent: true })} disabled={busy} />
          </div>
          {audit.length === 0 ? (
            <Hint text={t('hooksAuditEmpty')} />
          ) : (
            <div data-hooks-audit-list="true">
              {audit.slice(0, 20).map((entry) => (
                <div className="wx-hooks-audit-row" key={entry.id}>
                  <span className="wx-hooks-mono" style={{ color: 'var(--wx-label-tertiary)' }}>
                    {formatAuditClock(entry.time)}
                  </span>
                  <span className="wx-hooks-badge">{entry.event}</span>
                  <span className="wx-hooks-mono" style={{ color: 'var(--wx-label-primary)' }}>{entry.toolName}</span>
                  <span className="wx-hooks-badge" data-tone={outcomeTone(entry.outcome)}>
                    {t(outcomeLabelKey(entry.outcome))}
                  </span>
                  <span className="wx-hooks-mono" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--wx-label-secondary)' }} title={entry.reason ?? entry.command}>
                    {entry.reason ?? entry.command}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 协议速查 */}
        <section className="wx-agent-card" data-hooks-card="protocol">
          <h3 className="wx-hooks-title">{t('hooksProtocolTitle')}</h3>
          <div className="wx-hooks-pre">{t('hooksProtocolBody')}</div>
        </section>
      </div>
    </div>
  )
}
