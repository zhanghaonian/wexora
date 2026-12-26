/**
 * 智能体页 · Agent 预设标签页（P1-2 Agent Studio）。
 *
 * 左侧预设列表（用户 + 系统），右侧编辑器：基础信息 / 配置 JSON / 提示词正文 /
 * 提示词层 / 版本历史，以及保存、发布、归档、回滚、导出、导入、复制、打开目录、
 * 离线试运行（dry run）与「用于当前会话」。
 *
 * 系统预设只读，可一键复制为可编辑的用户预设；这里不假装有在线市场，
 * 社区预设需要服务端 catalog 才能出现。
 */

import React from 'react'
import type {
  AgentHost,
  AgentPresetDocument,
  AgentPresetDryRun,
  AgentPresetRootInfo,
  AgentPresetSummary,
  PresetCanaryState,
  PresetEvalRun,
  PresetEvalSuite,
  PresetTelemetry,
} from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  type Translate,
} from './shared'

export interface PresetsTabProps {
  host: AgentHost
  t: Translate
  sessionId: string | undefined
}

interface PresetForm {
  name: string
  description: string
  config: string
  content: string
}

const fieldStyle: React.CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  height: 30,
  padding: '0 10px',
  border: '1px solid var(--wx-border-l2)',
  borderRadius: 8,
  background: 'var(--wx-bg-layer-1)',
  color: 'var(--wx-label-primary)',
  fontSize: 12.5,
}

const areaStyle: React.CSSProperties = {
  ...fieldStyle,
  height: 'auto',
  padding: 10,
  resize: 'vertical',
  fontFamily: 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
  fontSize: 12,
  lineHeight: '18px',
}

const labelStyle: React.CSSProperties = {
  display: 'block',
  margin: '0 0 4px',
  color: 'var(--wx-label-secondary)',
  fontSize: 11.5,
  lineHeight: '17px',
}

function statusLabel(t: Translate, status: AgentPresetSummary['status']): string {
  switch (status) {
    case 'published':
      return t('presetPublished')
    case 'archived':
      return t('presetArchived')
    case 'pending':
      return t('presetPending')
    default:
      return t('presetDraft')
  }
}

function trustLabel(t: Translate, trust: string): string {
  return trust === 'system' ? t('presetSystem') : t('presetUser')
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString()
}

function Section(props: { title: string; hint?: string; children: React.ReactNode }): React.ReactNode {
  return (
    <div style={{ marginTop: 14 }}>
      <div style={{ fontWeight: 600, fontSize: 13, lineHeight: '20px' }}>{props.title}</div>
      {props.hint === undefined ? null : <Hint text={props.hint} />}
      {props.children}
    </div>
  )
}

export function PresetsTab(props: PresetsTabProps): React.ReactNode {
  const { host, t, sessionId } = props
  const [roster, setRoster] = React.useState<{
    presets: AgentPresetSummary[]
    authorable: boolean
    hasDocument: boolean
  }>({ presets: [], authorable: false, hasDocument: false })
  const [roots, setRoots] = React.useState<AgentPresetRootInfo[]>([])
  const [selectedId, setSelectedId] = React.useState<string | undefined>(undefined)
  const [doc, setDoc] = React.useState<AgentPresetDocument | undefined>(undefined)
  const [form, setForm] = React.useState<PresetForm>({ name: '', description: '', config: '{}', content: '' })
  const [dryRun, setDryRun] = React.useState<AgentPresetDryRun | undefined>(undefined)
  const [suites, setSuites] = React.useState<PresetEvalSuite[]>([])
  const [runs, setRuns] = React.useState<PresetEvalRun[]>([])
  const [gate, setGate] = React.useState<{ ok: boolean; reason: string; run: PresetEvalRun | null } | null>(null)
  const [canaries, setCanaries] = React.useState<PresetCanaryState[]>([])
  const [telemetry, setTelemetry] = React.useState<PresetTelemetry | null>(null)
  const [suiteDraft, setSuiteDraft] = React.useState('')
  const [canaryPercent, setCanaryPercent] = React.useState(5)
  const [dsl, setDsl] = React.useState('')
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const loadedRef = React.useRef(false)

  const loadGovernance = React.useCallback(async (id: string): Promise<void> => {
    try {
      const [suiteInfo, runInfo, gateInfo, canaryInfo, telemetryInfo] = await Promise.all([
        host.presetEvalSuites().catch(() => ({ suites: [] as PresetEvalSuite[] })),
        host.presetEvalRuns(id, 10).catch(() => ({ runs: [] as PresetEvalRun[] })),
        host.presetPublishGate(id).catch(() => null),
        host.presetCanaryStatus(id).catch(() => ({ canaries: [] as PresetCanaryState[] })),
        host.presetTelemetry(id).catch(() => null),
      ])
      setSuites(suiteInfo.suites)
      setRuns(runInfo.runs)
      setGate(gateInfo)
      setCanaries(canaryInfo.canaries)
      setTelemetry(telemetryInfo)
      const customSuiteId = `preset-${id}`
      const custom = suiteInfo.suites.find((suite) => suite.id === customSuiteId)
      // 没有自定义 suite 时给出可编辑的默认草稿；否则切到下一个预设会
      // 残留上一个预设的用例，用户会误把旧用例保存到新预设。
      setSuiteDraft(JSON.stringify(custom ?? {
        id: customSuiteId,
        name: id + " · 回归集",
        cases: [],
        thresholds: { passRate: 0.8, maxAvgCostUsd: 2, maxAvgLatencyMs: 120000, maxToolDenialRate: 0.2 },
      }, null, 2))
    } catch {
      /* 治理面板不可用不能阻断预设编辑 */
    }
  }, [host])

  const open = React.useCallback(async (id: string): Promise<void> => {
    setSelectedId(id)
    try {
      const next = await host.presetRead(id)
      setDoc(next)
      setForm({
        name: next.name ?? '',
        description: next.description ?? '',
        config: JSON.stringify(next.config ?? {}, null, 2),
        content: next.content ?? '',
      })
      setError('')
      void loadGovernance(id)
    } catch (cause) {
      setDoc(undefined)
      setError(`${t('presetLoadFailed')}: ${messageOf(cause, t)}`)
    }
  }, [host, loadGovernance, t])

  const reload = React.useCallback(async (targetId?: string): Promise<void> => {
    setLoading(true)
    try {
      const [nextRoster, rootInfo] = await Promise.all([
        host.presetList(),
        host.presetRoots().catch(() => ({ roots: [] as AgentPresetRootInfo[] })),
      ])
      setRoster(nextRoster)
      setRoots(rootInfo.roots)
      const nextId = targetId
        ?? nextRoster.presets.find((item) => item.isDefault)?.id
        ?? nextRoster.presets[0]?.id
      if (nextId === undefined) {
        setSelectedId(undefined)
        setDoc(undefined)
        return
      }
      await open(nextId)
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, open, t])

  React.useEffect(() => {
    if (loadedRef.current) return
    loadedRef.current = true
    void reload()
  }, [reload])

  const run = (action: () => Promise<unknown>, success?: string): void => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice(success ?? '')
    void action()
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const save = (): void => {
    if (doc === undefined || busy) return
    if (doc.trust === 'system') {
      setError(t('presetReadOnlyHint'))
      return
    }
    if (form.name.trim().length === 0) {
      setError(t('presetNameRequired'))
      return
    }
    let config: unknown
    try {
      config = JSON.parse(form.config)
    } catch {
      setError(t('presetConfigInvalid'))
      return
    }
    run(async () => {
      await host.presetUpdate(doc.agentPreset, {
        name: form.name.trim(),
        description: form.description.trim(),
        content: form.content,
        config,
      })
      setNotice(t('presetSaved'))
      await reload(doc.agentPreset)
    })
  }

  const publish = (): void => {
    if (doc === undefined) return
    run(async () => {
      await host.presetPublish(doc.agentPreset)
      setNotice(t('presetPublished'))
      await reload(doc.agentPreset)
    })
  }

  const archive = (): void => {
    if (doc === undefined) return
    run(async () => {
      await host.presetArchive(doc.agentPreset)
      setNotice(t('presetArchivedDone'))
      await reload(doc.agentPreset)
    })
  }

  const remove = (): void => {
    if (doc === undefined || !window.confirm(t('presetDeleteConfirm'))) return
    const id = doc.agentPreset
    run(async () => {
      await host.presetRemove(id)
      setNotice(t('presetDeleted'))
      setDoc(undefined)
      await reload()
    })
  }

  const copyFrom = (from: string, name: string): void => {
    const id = `preset-${Date.now().toString(36)}`
    run(async () => {
      await host.presetCopy(from, id, name)
      setNotice(t('presetCopied', { id }))
      await reload(id)
    })
  }

  const create = (): void => {
    const id = `preset-${Date.now().toString(36)}-new`
    const dslText = JSON.stringify({
      schema: 2,
      format: 'wexora-v2',
      id,
      name: t('presetUntitled'),
      description: '',
      content: t('presetPromptPlaceholder'),
      config: {},
      layers: {},
    }, null, 2)
    run(async () => {
      const created = await host.presetImport(dslText)
      setNotice(t('presetImportDone', { id: created.agentPreset }))
      await reload(created.agentPreset)
    })
  }

  const importDsl = (): void => {
    if (dsl.trim().length === 0) return
    run(async () => {
      const created = await host.presetImport(dsl)
      setNotice(t('presetImportDone', { id: created.agentPreset }))
      setDsl('')
      await reload(created.agentPreset)
    })
  }

  const exportPreset = (): void => {
    if (doc === undefined) return
    run(async () => {
      const exported = await host.presetExport(doc.agentPreset)
      setDsl(exported.dsl)
      setNotice(t('presetExport'))
    })
  }

  const openDocument = (): void => {
    if (doc === undefined) return
    run(async () => {
      const opened = await host.presetOpenDocument(doc.agentPreset)
      setNotice(opened.opened ? t('presetOpened') : `${t('presetOpenPath')}: ${opened.path}`)
    })
  }

  const rollback = (version: number): void => {
    if (doc === undefined) return
    run(async () => {
      await host.presetRollback(doc.agentPreset, version)
      setNotice(t('presetRolledBack', { version: String(version) }))
      await reload(doc.agentPreset)
    })
  }

  const dryRunPreset = (): void => {
    if (doc === undefined || busy) return
    setBusy(true)
    setError('')
    void host
      .presetDryRun(doc.agentPreset)
      .then((value) => setDryRun(value))
      .catch((cause) => setError(messageOf(cause, t)))
      .finally(() => setBusy(false))
  }

  const runEvalNow = (): void => {
    if (doc === undefined) return
    const id = doc.agentPreset
    run(async () => {
      // 只有自定义 suite 已保存时才显式传 suiteId；否则让服务端按
      // preset.config.eval.suite / default 解析，避免首次 eval 直接 404。
      const customSuiteId = suites.some((suite) => suite.id === `preset-${id}`) ? `preset-${id}` : undefined
      const result = await host.presetEvalRun(
        id,
        customSuiteId === undefined ? undefined : { suiteId: customSuiteId },
      )
      setNotice(t('presetEvalDone'))
      await loadGovernance(id)
      return result
    })
  }

  const saveSuite = (): void => {
    if (doc === undefined) return
    const id = doc.agentPreset
    let parsed: { name?: string; cases?: PresetEvalSuite['cases']; thresholds?: PresetEvalSuite['thresholds'] }
    try {
      parsed = JSON.parse(suiteDraft)
    } catch {
      setError(t('presetSuiteInvalid'))
      return
    }
    run(async () => {
      await host.presetEvalSuiteSave({
        id: `preset-${id}`,
        name: parsed.name,
        cases: parsed.cases,
        thresholds: parsed.thresholds,
      })
      setNotice(t('presetSuiteSaved'))
      await loadGovernance(id)
    })
  }

  const applyCanary = (): void => {
    if (doc === undefined) return
    const id = doc.agentPreset
    const baselinePresetId = roster.presets.find((preset) => preset.isDefault)?.id ?? id
    run(async () => {
      await host.presetCanarySet({ presetId: id, baselinePresetId, percent: canaryPercent })
      setNotice(t('presetCanarySaved'))
      await loadGovernance(id)
    })
  }

  const selectForSession = (): void => {
    if (sessionId === undefined) {
      setError(t('presetNoSession'))
      return
    }
    if (doc === undefined) return
    run(async () => {
      await host.presetSelect(sessionId, doc.agentPreset)
      setNotice(t('presetSelected'))
    })
  }

  const official = roster.presets.filter((preset) => preset.trust === 'system')

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <span />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <AgentButton label={t('refresh')} disabled={loading} onClick={() => void reload(selectedId)} />
          <AgentButton label={t('presetNew')} variant="primary" disabled={busy} onClick={create} />
        </div>
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(220px, 280px) minmax(0, 1fr)',
          gap: 12,
          alignItems: 'start',
        }}
      >
        <div className="wx-agent-card" style={{ padding: 8 }}>
          {roster.presets.length === 0 ? (
            loading ? <Hint text={t('loading')} /> : <EmptyState text={t('presetsEmpty')} />
          ) : (
            roster.presets.map((preset) => {
              const active = preset.id === selectedId
              return (
                <div
                  key={preset.id}
                  role="button"
                  tabIndex={0}
                  className="wx-agent-row"
                  onClick={() => void open(preset.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') void open(preset.id)
                  }}
                  style={{
                    cursor: 'pointer',
                    borderRadius: 8,
                    background: active ? 'var(--wx-interactive-bg-hover)' : 'transparent',
                    border: `1px solid ${active ? 'var(--wx-state-business-primary)' : 'transparent'}`,
                  }}
                >
                  <div className="wx-agent-row-main">
                    <span className="wx-agent-row-title">{preset.name ?? preset.id}</span>
                    <span className="wx-agent-row-meta">
                      {`${preset.id} · ${trustLabel(t, preset.trust)} · ${statusLabel(t, preset.status)}`}
                      {preset.version === undefined ? '' : ` · v${preset.version}`}
                    </span>
                  </div>
                  <StatusChip
                    label={preset.broken !== undefined
                      ? t('presetBroken')
                      : preset.compatible ? t('presetCompatible') : t('presetIncompatible')}
                    color={preset.broken !== undefined
                      ? 'var(--wx-error)'
                      : preset.compatible ? 'var(--wx-success)' : 'var(--wx-error)'}
                  />
                  {preset.isDefault && <StatusChip label={t('presetDefault')} color="var(--wx-state-business-primary)" />}
                </div>
              )
            })
          )}
        </div>

        <div>
          {doc === undefined ? (
            <div className="wx-agent-card"><Hint text={t('presetSelectHint')} /></div>
          ) : (
            <div className="wx-agent-card">
              <div className="wx-agent-section-head">
                <span className="wx-agent-row-title">{doc.name ?? doc.agentPreset}</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <AgentButton
                    label={t('presetSelectForSession')}
                    disabled={busy || sessionId === undefined}
                    onClick={selectForSession}
                  />
                  <AgentButton label={t('presetDryRun')} disabled={busy} onClick={dryRunPreset} />
                  <AgentButton label={t('presetCopy')} disabled={busy} onClick={() => copyFrom(doc.agentPreset, `${doc.name ?? doc.agentPreset} · ${t('presetCopy')}`)} />
                  <AgentButton label={t('presetOpen')} disabled={busy} onClick={openDocument} />
                  <AgentButton label={t('presetExport')} disabled={busy} onClick={exportPreset} />
                </div>
              </div>

              <div className="wx-agent-row-meta" style={{ marginTop: 4 }}>
                {`${t('presetId')}: ${doc.agentPreset} · ${t('presetTrust')}: ${trustLabel(t, doc.trust)} · ${t('presetStatus')}: ${statusLabel(t, doc.status)}`}
                {doc.version === undefined ? '' : ` · ${t('presetVersion')}: v${doc.version}`}
              </div>

              {doc.trust === 'system' && (
                <p className="wx-agent-hint" style={{ marginTop: 8 }}>{t('presetReadOnlyHint')}</p>
              )}

              <Section title={t('presetBasic')}>
                <label style={labelStyle} htmlFor="wx-preset-name">{t('presetName')}</label>
                <input
                  id="wx-preset-name"
                  style={fieldStyle}
                  value={form.name}
                  placeholder={t('presetNamePlaceholder')}
                  readOnly={doc.trust === 'system'}
                  onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                />
                <label style={{ ...labelStyle, marginTop: 8 }} htmlFor="wx-preset-description">
                  {t('presetDescription')}
                </label>
                <input
                  id="wx-preset-description"
                  style={fieldStyle}
                  value={form.description}
                  placeholder={t('presetDescriptionPlaceholder')}
                  readOnly={doc.trust === 'system'}
                  onChange={(event) => setForm((prev) => ({ ...prev, description: event.target.value }))}
                />
              </Section>

              <Section title={t('presetConfig')} hint={t('presetConfigHint')}>
                <textarea
                  style={{ ...areaStyle, minHeight: 180 }}
                  value={form.config}
                  readOnly={doc.trust === 'system'}
                  spellCheck={false}
                  onChange={(event) => setForm((prev) => ({ ...prev, config: event.target.value }))}
                />
              </Section>

              <Section title={t('presetPrompt')}>
                <textarea
                  style={{ ...areaStyle, minHeight: 200 }}
                  value={form.content}
                  placeholder={t('presetPromptPlaceholder')}
                  readOnly={doc.trust === 'system'}
                  onChange={(event) => setForm((prev) => ({ ...prev, content: event.target.value }))}
                />
              </Section>

              <Section title={t('presetLayers')}>
                {Object.keys(doc.layers).length === 0 ? (
                  <Hint text={t('presetLayersEmpty')} />
                ) : (
                  Object.entries(doc.layers).map(([name, body]) => (
                    <details key={name} className="wx-agent-approval-args" style={{ marginTop: 6 }}>
                      <summary>{name}</summary>
                      <pre>{body}</pre>
                    </details>
                  ))
                )}
              </Section>

              <Section title={t('presetVersions')}>
                {doc.versions.length === 0 ? (
                  <Hint text={t('presetVersionEmpty')} />
                ) : (
                  <div className="wx-agent-card" style={{ padding: 8 }}>
                    {[...doc.versions].reverse().map((version) => (
                      <div key={version.version} className="wx-agent-row">
                        <div className="wx-agent-row-main">
                          <span className="wx-agent-row-title">
                            {`${t('presetVersion')} v${version.version}`}
                            {version.version === doc.version ? ` · ${t('presetDefault')}` : ''}
                          </span>
                          <span className="wx-agent-row-meta">
                            {`${formatTime(version.at)} · ${version.by} · ${version.hash}`}
                          </span>
                        </div>
                        <AgentButton
                          label={t('presetRollback')}
                          disabled={busy || version.version === doc.version}
                          onClick={() => rollback(version.version)}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </Section>

              <Section title={t('presetGovernance')} hint={t('presetGovernanceHint')}>
                <div className="wx-agent-row">
                  <div className="wx-agent-row-main">
                    <span className="wx-agent-row-title">{t('presetEvalGate')}</span>
                    <span className="wx-agent-row-meta">
                      {gate === null
                        ? '—'
                        : `${gate.ok ? t('presetEvalGatePass') : t('presetEvalGateFail')}${gate.reason.length === 0 ? '' : ` · ${gate.reason}`}`}
                    </span>
                  </div>
                  <StatusChip
                    label={gate?.ok === true ? t('presetEvalGatePass') : t('presetEvalGateFail')}
                    color={gate?.ok === true ? 'var(--wx-success)' : 'var(--wx-error)'}
                  />
                  <AgentButton label={t('presetEvalRun')} disabled={busy} onClick={runEvalNow} />
                </div>

                <label style={{ ...labelStyle, marginTop: 8 }} htmlFor="wx-preset-suite">
                  {t('presetSuiteCases')}
                </label>
                <textarea
                  id="wx-preset-suite"
                  style={{ ...areaStyle, minHeight: 120 }}
                  value={suiteDraft}
                  spellCheck={false}
                  onChange={(event) => setSuiteDraft(event.target.value)}
                />
                <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                  <AgentButton label={t('presetSaveSuite')} disabled={busy} onClick={saveSuite} />
                </div>

                {runs.length > 0 && (
                  <div className="wx-agent-card" style={{ marginTop: 8, padding: 8 }}>
                    {runs.slice(0, 3).map((item) => (
                      <div key={item.id} className="wx-agent-row">
                        <div className="wx-agent-row-main">
                          <span className="wx-agent-row-title">
                            {formatTime(item.at)}
                            {item.mode === 'live' ? ` · ${t('presetEvalModeLive')}` : ` · ${t('presetEvalModeOffline')}`}
                          </span>
                          <span className="wx-agent-row-meta">
                            {`${t('presetEvalPassRate')}: ${Math.round(item.passRate * 100)}% · ${t('presetEvalCost')}: ${(item.avgCostUsd ?? item.totalCostUsd).toFixed(4)} · ${t('presetEvalLatency')}: ${item.avgLatencyMs}ms · ${t('presetEvalToolDenial')}: ${Math.round(item.toolDenialRate * 100)}%`}
                          </span>
                        </div>
                        <StatusChip
                          label={item.ok ? t('presetEvalGatePass') : t('presetEvalGateFail')}
                          color={item.ok ? 'var(--wx-success)' : 'var(--wx-error)'}
                        />
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
                  <label style={labelStyle} htmlFor="wx-preset-canary-percent">
                    {t('presetCanaryPercent')}
                  </label>
                  <input
                    id="wx-preset-canary-percent"
                    type="number"
                    min={0}
                    max={100}
                    style={{ ...fieldStyle, width: 90 }}
                    value={canaryPercent}
                    onChange={(event) => setCanaryPercent(Number(event.target.value))}
                  />
                  <AgentButton label={t('presetCanaryApply')} disabled={busy} onClick={applyCanary} />
                </div>
                {canaries.map((canary) => (
                  <div key={canary.presetId} className="wx-agent-row">
                    <div className="wx-agent-row-main">
                      <span className="wx-agent-row-title">
                        {`${canary.presetId} · ${canary.percent}%`}
                      </span>
                      <span className="wx-agent-row-meta">
                        {`${t('presetCanaryBaseline')}: ${canary.baselinePresetId}`}
                        {canary.reason === undefined ? '' : ` · ${canary.reason}`}
                      </span>
                    </div>
                    <StatusChip
                      label={canary.enabled ? t('presetCanaryEnabled') : t('presetCanaryDisabled')}
                      color={canary.enabled ? 'var(--wx-state-business-primary)' : 'var(--wx-label-tertiary)'}
                    />
                  </div>
                ))}

                {telemetry === null || telemetry.aggregates.length === 0 ? (
                  <Hint text={t('presetTelemetryEmpty')} />
                ) : (
                  telemetry.aggregates.map((item) => (
                    <div key={item.presetId} className="wx-agent-row">
                      <div className="wx-agent-row-main">
                        <span className="wx-agent-row-title">{item.presetId}</span>
                        <span className="wx-agent-row-meta">
                          {`${t('presetTelemetrySessions')}: ${item.sessions} · ${t('presetTelemetryAvgTurns')}: ${item.avgTurns} · ${t('presetTelemetryAvgCost')}: ${item.avgCostUsd} · ${t('presetTelemetryErrorRate')}: ${Math.round(item.errorRate * 100)}% · ${t('presetTelemetryToolDenial')}: ${Math.round(item.toolDenialRate * 100)}%`}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </Section>

              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 14 }}>
                <AgentButton label={t('presetSave')} variant="primary" disabled={busy || doc.trust === 'system'} onClick={save} />
                <AgentButton label={t('presetPublish')} disabled={busy || doc.trust === 'system'} onClick={publish} />
                <AgentButton label={t('presetArchive')} disabled={busy || doc.trust === 'system'} onClick={archive} />
                <AgentButton label={t('presetDelete')} variant="danger" disabled={busy || doc.trust === 'system'} onClick={remove} />
              </div>

              {dryRun !== undefined && (
                <div className="wx-agent-card" style={{ marginTop: 12 }}>
                  <div className="wx-agent-row">
                    <div className="wx-agent-row-main">
                      <span className="wx-agent-row-title">{t('presetDryRun')}</span>
                      <span className="wx-agent-row-meta">
                        {`${t('presetPromptTokens')}: ${dryRun.estimatedPromptTokens} · ${t('presetEvalTokens')}: ${dryRun.estimatedEvalTokens}`}
                      </span>
                    </div>
                    <StatusChip
                      label={dryRun.ok ? t('presetDryRunOk') : t('presetDryRunFailed')}
                      color={dryRun.ok ? 'var(--wx-success)' : 'var(--wx-error)'}
                    />
                    <AgentButton label={t('close')} onClick={() => setDryRun(undefined)} />
                  </div>
                  <ul style={{ margin: '8px 0 0', paddingLeft: 18, fontSize: 12, lineHeight: '19px', color: 'var(--wx-label-secondary)' }}>
                    {dryRun.checks.map((check) => (
                      <li key={check.id}>{`${check.ok ? '✓' : '✗'} ${check.id} — ${check.detail}`}</li>
                    ))}
                  </ul>
                  <div style={{ marginTop: 8, fontSize: 12, lineHeight: '19px', color: 'var(--wx-label-tertiary)' }}>
                    <div>{`${t('presetTools')}: ${dryRun.tools.allow.join(', ') || '—'}`}</div>
                    <div>{`${t('presetSkills')}: ${dryRun.skills.include.join(', ') || '—'}`}</div>
                    <div>{`${t('presetMcp')}: ${dryRun.mcp.servers.length}`}</div>
                    <div>{`${t('presetPlugins')}: ${dryRun.plugins.enabled.join(', ') || '—'}`}</div>
                    <div>{`${t('presetLimits')}: ${dryRun.limits.maxTurns ?? '—'} / $${dryRun.limits.maxCostUsd ?? '—'}`}</div>
                  </div>
                  {dryRun.evals.length > 0 && (
                    <details className="wx-agent-approval-args">
                      <summary>{`${t('presetEvals')} (${dryRun.evals.length})`}</summary>
                      <pre>{JSON.stringify(dryRun.evals, null, 2)}</pre>
                    </details>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="wx-agent-card" style={{ marginTop: 12 }}>
        <div className="wx-agent-section-head">
          <span className="wx-agent-row-title">{t('presetMarket')}</span>
          <span />
        </div>
        <Hint text={t('presetMarketHint')} />
        {official.length === 0 ? (
          <EmptyState text={t('presetMarketEmpty')} />
        ) : (
          official.map((preset) => (
            <div key={preset.id} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{preset.name ?? preset.id}</span>
                <span className="wx-agent-row-meta">
                  {`${preset.id} · ${preset.description ?? ''}`}
                </span>
              </div>
              <AgentButton
                label={t('presetCopy')}
                disabled={busy}
                onClick={() => copyFrom(preset.id, `${preset.name ?? preset.id} · ${t('presetCopy')}`)}
              />
            </div>
          ))
        )}
        {roots.length > 0 && (
          <div style={{ marginTop: 10, fontSize: 12, lineHeight: '19px', color: 'var(--wx-label-tertiary)' }}>
            {roots.map((root) => (
              <div key={String(root.id)}>
                {`${t('presetRoot')}: ${String(root.label ?? root.id)} · ${String(root.path ?? '')} · ${root.writable === false ? t('presetSystem') : t('presetUser')}`}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="wx-agent-card" style={{ marginTop: 12 }}>
        <div className="wx-agent-section-head">
          <span className="wx-agent-row-title">{t('presetImport')}</span>
          <span />
        </div>
        <Hint text={t('presetImportHint')} />
        <textarea
          style={{ ...areaStyle, marginTop: 8, minHeight: 160 }}
          value={dsl}
          spellCheck={false}
          onChange={(event) => setDsl(event.target.value)}
        />
        <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
          <AgentButton label={t('presetImport')} variant="primary" disabled={busy || dsl.trim().length === 0} onClick={importDsl} />
          <AgentButton label={t('close')} disabled={dsl.length === 0} onClick={() => setDsl('')} />
        </div>
      </div>
    </section>
  )
}