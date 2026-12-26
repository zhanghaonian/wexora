/**
 * 规则管理标签页：项目指令链（WEXORA.md / AGENTS.md / AGENTS.local.md）+ 用户全局规则
 * + `.wexora/rules/*.md` 模块规则（始终生效 / 按文件匹配 / 模型按需）的可视化编辑。
 *
 * 保存直接落盘对应 Markdown 文件，后端每轮装配 `readProjectPrompt` 重新读取并
 * 通过 digest 变化触发 `session/instructions-changed`，因此保存后下一轮立即生效。
 */
import React from 'react'
import { callRpc } from '@/features/chat/rpc-bridge'
import { useT } from '@/features/i18n-bridge'
import { AGENT_NS } from '../locales'
import {
  AGENT_CSS,
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
} from './shared'
import {
  buildChainRows,
  draftForNewModular,
  draftForNewProjectChain,
  draftFromChainRow,
  draftFromModular,
  parseGlobsInput,
  type ModularRuleView,
  type RuleDraft,
  type RulesOverviewView,
} from './rules-ui-utils'

const RULES_CSS = `
.wx-rules-layout{display:grid;grid-template-columns:270px minmax(0,1fr);gap:14px;margin-top:4px}
@media (max-width:980px){.wx-rules-layout{grid-template-columns:1fr}}
.wx-rules-list{display:flex;flex-direction:column;gap:4px;max-height:520px;overflow-y:auto}
.wx-rules-group-title{font-size:11.5px;font-weight:600;color:var(--wx-label-tertiary);padding:8px 4px 4px}
.wx-rules-item{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;padding:8px 10px;border-radius:8px;
  border:1px solid transparent;background:transparent;color:var(--wx-label-primary);cursor:pointer;font:inherit}
.wx-rules-item:hover{background:var(--wx-bg-layer-1)}
.wx-rules-item[data-active="true"]{background:var(--wx-bg-layer-2);border-color:var(--wx-state-business-primary,#4176e6)}
.wx-rules-item-title{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-rules-item-meta{font-size:11px;color:var(--wx-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-rules-badges{display:flex;gap:4px;flex-wrap:wrap}
.wx-rules-pill{font-size:10.5px;line-height:16px;padding:0 6px;border-radius:999px;background:var(--wx-bg-layer-2);color:var(--wx-label-secondary)}
.wx-rules-pill[data-tone="primary"]{background:rgba(65,118,230,.12);color:var(--wx-state-business-primary,#4176e6)}
.wx-rules-pill[data-tone="ok"]{background:rgba(34,197,90,.13);color:#16a34a}
.wx-rules-pill[data-tone="warn"]{background:rgba(245,158,11,.15);color:#b45309}
.wx-rules-pre{max-height:260px;overflow:auto;margin:8px 0 0;padding:10px 12px;border-radius:8px;background:var(--wx-bg-layer-1);
  font:12px/1.55 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;color:var(--wx-label-secondary)}
.wx-rules-editor-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media (max-width:860px){.wx-rules-editor-grid{grid-template-columns:1fr}}
.wx-rules-label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--wx-label-secondary)}
`

function modeLabelKey(mode: string): string {
  if (mode === 'specificFiles') return 'rulesModeSpecific'
  if (mode === 'model') return 'rulesModeModel'
  return 'rulesModeAlways'
}

export function RulesTab(props: { sessionId?: string; workspaceId?: string }): React.ReactNode {
  const t = useT(AGENT_NS)
  const [overview, setOverview] = React.useState<RulesOverviewView | null>(null)
  const [cwdInput, setCwdInput] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState<RuleDraft | null>(null)
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [showPreview, setShowPreview] = React.useState(false)
  const [tryMatch, setTryMatch] = React.useState('')

  const loadOverview = React.useCallback(
    async (opts?: { cwd?: string; promptText?: string; silent?: boolean }): Promise<RulesOverviewView | null> => {
      if (!opts?.silent) setLoading(true)
      try {
        const payload: Record<string, unknown> = {}
        if (opts?.cwd !== undefined && opts.cwd.trim().length > 0) payload.cwd = opts.cwd.trim()
        else if (props.sessionId !== undefined && props.sessionId.length > 0) payload.sessionId = props.sessionId
        else if (cwdInput.trim().length > 0) payload.cwd = cwdInput.trim()
        if (opts?.promptText !== undefined && opts.promptText.trim().length > 0) payload.promptText = opts.promptText.trim()
        const next = (await callRpc('rules.overview', payload)) as RulesOverviewView
        setOverview(next)
        setCwdInput(next.cwd)
        setError('')
        return next
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        return null
      } finally {
        if (!opts?.silent) setLoading(false)
      }
    },
    [cwdInput, props.sessionId],
  )

  // 初次挂载（或会话切换）时按 sessionId 加载；手动加载目录用按钮显式触发。
  React.useEffect(() => {
    setDraft(null)
    setSelectedKey(null)
    void loadOverview().then((next) => {
      if (next === null) return
      const rows = buildChainRows(next)
      if (rows.length > 0) {
        const first = rows[0]!
        setSelectedKey(first.key)
        setDraft(draftFromChainRow(first))
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId])

  // 试匹配输入 350ms 防抖刷新命中状态与预览
  const firstMatchRender = React.useRef(true)
  React.useEffect(() => {
    if (firstMatchRender.current) {
      firstMatchRender.current = false
      return undefined
    }
    const timer = window.setTimeout(() => {
      if (overview !== null || cwdInput.trim().length > 0) {
        void loadOverview({ cwd: cwdInput, promptText: tryMatch, silent: true })
      }
    }, 350)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tryMatch])

  const selectChainRow = (key: string): void => {
    if (overview === null) return
    const row = buildChainRows(overview).find((r) => r.key === key)
    if (!row) return
    setSelectedKey(row.key)
    setDraft(draftFromChainRow(row))
    setConfirmDelete(false)
    setNotice('')
    setError('')
  }

  const selectModularRow = (rule: ModularRuleView): void => {
    setSelectedKey(`rule:${rule.fileName}`)
    setDraft(draftFromModular(rule))
    setConfirmDelete(false)
    setNotice('')
    setError('')
  }

  const startNewModular = (): void => {
    if (overview === null) return
    setSelectedKey('new:rule')
    setDraft(draftForNewModular(overview.rules.map((r) => r.fileName)))
    setConfirmDelete(false)
    setNotice('')
    setError('')
  }

  const startNewProjectChain = (): void => {
    setSelectedKey('new:project')
    setDraft(draftForNewProjectChain('AGENTS.md'))
    setConfirmDelete(false)
    setNotice('')
    setError('')
  }

  const saveDraft = async (): Promise<void> => {
    if (draft === null || busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const globs = parseGlobsInput(draft.globsText)
      const payload: Record<string, unknown> = { kind: draft.kind }
      if (props.sessionId !== undefined) payload.sessionId = props.sessionId
      if (draft.kind !== 'user') {
        payload.cwd = cwdInput
        payload.fileName = draft.fileName
      }
      if (draft.kind === 'rule') {
        payload.description = draft.description
        payload.mode = draft.mode
        payload.globs = globs
      }
      payload.content = draft.content
      await callRpc('rules.saveFile', payload)
      const next = await loadOverview({ ...(draft.kind === 'user' && !cwdInput ? {} : { cwd: cwdInput }) })
      if (draft.kind === 'rule') setSelectedKey(`rule:${draft.fileName}`)
      else if (draft.kind === 'user') setSelectedKey('chain:user')
      else if (next !== null) {
        const found = buildChainRows(next).find((r) => r.kind === 'project' && r.fileName === draft.fileName)
        if (found) {
          setSelectedKey(found.key)
          setDraft({ ...draft, isNew: false, path: found.path })
        }
      }
      if (draft.kind === 'rule' || draft.kind === 'user') setDraft((prev) => (prev !== null ? { ...prev, isNew: false } : prev))
      setConfirmDelete(false)
      setNotice(t('rulesSavedNotice'))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const removeRule = async (): Promise<void> => {
    if (draft === null || draft.kind !== 'rule' || busy) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await callRpc('rules.deleteRule', {
        ...(props.sessionId !== undefined ? { sessionId: props.sessionId } : {}),
        cwd: cwdInput,
        fileName: draft.fileName,
      })
      const next = await loadOverview({ cwd: cwdInput })
      const rows = next !== null ? buildChainRows(next) : []
      if (rows.length > 0) {
        setSelectedKey(rows[0]!.key)
        setDraft(draftFromChainRow(rows[0]!))
      } else {
        setSelectedKey(null)
        setDraft(null)
      }
      setConfirmDelete(false)
      setNotice(t('rulesDeletedNotice'))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const chainRows = overview !== null ? buildChainRows(overview) : []
  const hasAgentsMd = chainRows.some((r) => r.kind === 'project' && r.fileName.toLowerCase() === 'agents.md')
  const chainBytes = overview !== null ? overview.chain.reduce((acc, item) => acc + item.bytes, 0) : 0

  return (
    <section className="wx-agent-section" data-wexora-rules-tab="">
      <style>{AGENT_CSS}{RULES_CSS}</style>

      <div className="wx-agent-card">
        <div className="wx-agent-toolbar" style={{ marginBottom: 6 }}>
          <span className="wx-agent-row-title" style={{ flex: 'none' }}>{t('rulesDirLabel')}</span>
          <input
            className="wx-agent-search"
            style={{ flex: 1, width: 'auto' }}
            value={cwdInput}
            placeholder="D:\\path\\to\\project"
            spellCheck={false}
            onChange={(e) => setCwdInput(e.target.value)}
          />
          <AgentButton label={t('rulesLoadDir')} disabled={loading} onClick={() => void loadOverview({ cwd: cwdInput })} />
          <AgentButton label={t('refresh')} disabled={loading} onClick={() => void loadOverview({ cwd: cwdInput })} />
        </div>
        <Hint text={t('rulesCwdHint')} />
        {overview !== null && (
          <div className="wx-rules-badges" style={{ marginTop: 4 }}>
            <span className="wx-rules-pill">root: {overview.rootDir}</span>
            <span className="wx-rules-pill">chain {Math.round(chainBytes / 1024 * 10) / 10} KB</span>
            {overview.omitted.length > 0 && <span className="wx-rules-pill" data-tone="warn">omitted {overview.omitted.length}</span>}
          </div>
        )}
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-hint" style={{ color: '#16a34a' }}>{notice}</p>}

      {overview === null && loading ? (
        <Hint text={t('loading')} />
      ) : overview === null ? (
        <EmptyState text={t('rulesSelectOrCreate')} />
      ) : (
        <>
          <div className="wx-agent-card">
            <div className="wx-agent-toolbar">
              <input
                className="wx-agent-search"
                style={{ flex: 1, width: 'auto' }}
                value={tryMatch}
                placeholder={t('rulesTryMatchPlaceholder')}
                onChange={(e) => setTryMatch(e.target.value)}
              />
              <AgentButton label={t('rulesPreviewToggle')} onClick={() => setShowPreview((v) => !v)} />
            </div>
            {showPreview && (
              <pre className="wx-rules-pre">{overview.previewPrompt.trim().length > 0 ? overview.previewPrompt : t('rulesPreviewEmpty')}</pre>
            )}
          </div>

          <div className="wx-rules-layout">
            <div className="wx-agent-card" style={{ padding: 10 }}>
              <div className="wx-rules-list">
                <div className="wx-rules-group-title">{t('rulesChainGroup')}</div>
                {chainRows.map((row) => {
                  const active = selectedKey === row.key
                  return (
                    <button
                      key={row.key}
                      type="button"
                      className="wx-rules-item"
                      data-active={active ? 'true' : undefined}
                      onClick={() => selectChainRow(row.key)}
                    >
                      <div className="wx-rules-badges">
                        <span className="wx-rules-pill" data-tone={row.kind === 'user' ? 'primary' : undefined}>
                          {row.kind === 'user' ? t('rulesScopeUser') : t('rulesScopeProject')}
                        </span>
                      </div>
                      <span className="wx-rules-item-title">{row.fileName}</span>
                      <span className="wx-rules-item-meta" title={row.path}>{row.path}</span>
                    </button>
                  )
                })}
                {!hasAgentsMd && (
                  <AgentButton label={t('rulesNewProjectChain')} onClick={startNewProjectChain} />
                )}

                <div className="wx-rules-group-title">{t('rulesModularGroup')}</div>
                {overview.rules.map((rule) => {
                  const active = selectedKey === `rule:${rule.fileName}`
                  return (
                    <button
                      key={rule.fileName}
                      type="button"
                      className="wx-rules-item"
                      data-active={active ? 'true' : undefined}
                      onClick={() => selectModularRow(rule)}
                    >
                      <div className="wx-rules-badges">
                        <span className="wx-rules-pill" data-tone="primary">{t(modeLabelKey(rule.mode))}</span>
                        {rule.mode === 'specificFiles' && rule.matchedNow !== null && (
                          <span className="wx-rules-pill" data-tone={rule.matchedNow ? 'ok' : 'warn'}>
                            {rule.matchedNow ? t('rulesMatchedNow') : t('rulesNotMatchedNow')}
                          </span>
                        )}
                      </div>
                      <span className="wx-rules-item-title">{rule.fileName}</span>
                      <span className="wx-rules-item-meta">{rule.description || t('rulesUntitled')}</span>
                    </button>
                  )
                })}
                <AgentButton label={t('rulesNewModular')} variant="primary" onClick={startNewModular} />
              </div>
            </div>

            <div className="wx-agent-card">
              {draft === null ? (
                <EmptyState text={t('rulesSelectOrCreate')} />
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {draft.kind === 'rule' ? (
                    <>
                      <div className="wx-rules-editor-grid">
                        <label className="wx-rules-label">
                          <span>{t('rulesFieldFileName')}</span>
                          <input
                            className="wx-agent-field"
                            value={draft.fileName}
                            readOnly={!draft.isNew}
                            onChange={(e) => setDraft({ ...draft, fileName: e.target.value })}
                          />
                        </label>
                        <label className="wx-rules-label">
                          <span>{t('rulesFieldMode')}</span>
                          <select
                            className="wx-agent-select"
                            value={draft.mode}
                            onChange={(e) => setDraft({ ...draft, mode: e.target.value as RuleDraft['mode'] })}
                          >
                            <option value="always">{t('rulesModeAlways')}</option>
                            <option value="specificFiles">{t('rulesModeSpecific')}</option>
                            <option value="model">{t('rulesModeModel')}</option>
                          </select>
                        </label>
                      </div>
                      <label className="wx-rules-label">
                        <span>{t('rulesFieldDesc')}</span>
                        <input
                          className="wx-agent-field"
                          value={draft.description}
                          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                        />
                      </label>
                      {(draft.mode === 'specificFiles' || draft.globsText.length > 0) && (
                        <label className="wx-rules-label">
                          <span>{t('rulesFieldGlobs')}</span>
                          <input
                            className="wx-agent-field"
                            value={draft.globsText}
                            placeholder="src/**/*.tsx, src/**/*.ts"
                            onChange={(e) => setDraft({ ...draft, globsText: e.target.value })}
                          />
                        </label>
                      )}
                    </>
                  ) : (
                    <div className="wx-rules-badges">
                      <StatusChip
                        color={draft.kind === 'user' ? 'ok' : 'muted'}
                        label={draft.kind === 'user' ? t('rulesScopeUser') : t('rulesScopeProject')}
                      />
                      <span className="wx-agent-row-meta">{draft.isNew ? t('rulesDraftNewHint') : draft.path}</span>
                    </div>
                  )}
                  <textarea
                    className="wx-agent-field wx-agent-textarea"
                    style={{ minHeight: 220, fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12.5 }}
                    placeholder={t('rulesBodyPlaceholder')}
                    value={draft.content}
                    onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                  />
                  <div className="wx-agent-toolbar" style={{ justifyContent: 'flex-end' }}>
                    {draft.kind === 'rule' && !draft.isNew && (
                      <AgentButton
                        label={confirmDelete ? t('rulesConfirmDelete') : t('rulesDelete')}
                        variant="danger"
                        disabled={busy}
                        onClick={() => void removeRule()}
                      />
                    )}
                    <AgentButton
                      label={t('rulesSave')}
                      variant="primary"
                      disabled={busy || (draft.kind === 'rule' && draft.fileName.trim().length === 0)}
                      onClick={() => void saveDraft()}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  )
}
