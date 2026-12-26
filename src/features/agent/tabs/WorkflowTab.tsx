/**
 * 智能体页 · 工作流标签页（P5-01 / P5-11 / P5-12 / P5-14）。
 *
 * 轻量编辑器：工作流列表 + YAML 编辑 + 保存 / 运行 / 运行历史 / 事件回放 /
 * 模板应用。不是拖拽画布，但足以编辑节点、参数和依赖。
 */

import { useT } from '../../i18n-bridge'
import { AGENT_NS } from '../locales'
import React from 'react'
import yaml from 'js-yaml'
import type { AgentHost, WorkflowHistoryEntry, WorkflowValidation } from '../host'
import {
  AgentButton,
  EmptyState,
  ErrorText,
  Hint,
  StatusChip,
  messageOf,
  type Translate,
} from './shared'
import { formatDateTime } from './format'

export interface WorkflowTabProps {
  host: AgentHost
  t: Translate
  /** P4：运行工作流时带上当前会话，节点里的写 / 执行工具才能过闸门。 */
  sessionId?: string
}

interface WorkflowSummary {
  id?: unknown
  name?: unknown
  version?: unknown
  description?: unknown
}

interface RunSummary {
  runId?: unknown
  workflowId?: unknown
  status?: unknown
  created_at?: unknown
  finished_at?: unknown
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

export function WorkflowTab(props: WorkflowTabProps): React.ReactNode {
  const tUi = useT(AGENT_NS);
  const { host, t } = props
  const [workflows, setWorkflows] = React.useState<WorkflowSummary[]>([])
  const [selectedId, setSelectedId] = React.useState('')
  const [source, setSource] = React.useState('')
  const [runs, setRuns] = React.useState<RunSummary[]>([])
  const [selectedRun, setSelectedRun] = React.useState<Record<string, unknown> | null>(null)
  const [checkpoint, setCheckpoint] = React.useState<
    | {
        runId: string
        workflowId: string
        status: string
        savedAt: number
        total: number
        completed: string[]
        pending: string[]
        failed: string[]
      }
    | undefined
  >(undefined)
  const [events, setEvents] = React.useState<unknown[]>([])
  const [templates, setTemplates] = React.useState<Array<{ id: string; name: string; description: string }>>([])
  const [history, setHistory] = React.useState<WorkflowHistoryEntry[]>([])
  const [validation, setValidation] = React.useState<WorkflowValidation | undefined>(undefined)
  const [loading, setLoading] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')

  const loadSpec = React.useCallback(
    async (id: string): Promise<void> => {
      if (id.length === 0) {
        setSource('')
        return
      }
      try {
        const spec = await host.workflowGet(id)
        setSource(yaml.dump(spec, { noRefs: true, lineWidth: 120 }))
      } catch (cause) {
        setError(messageOf(cause, t))
      }
    },
    [host, t],
  )

  const loadHistory = React.useCallback(
    async (id: string): Promise<void> => {
      if (id.length === 0) {
        setHistory([])
        return
      }
      try {
        setHistory(await host.workflowHistory(id))
      } catch (cause) {
        setError(messageOf(cause, t))
      }
    },
    [host, t],
  )

  const loadRuns = React.useCallback(
    async (id: string): Promise<void> => {
      try {
        setRuns(await host.workflowRuns(id.length > 0 ? id : undefined))
      } catch (cause) {
        setError(messageOf(cause, t))
      }
    },
    [host, t],
  )

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const list = await host.workflowList()
      setWorkflows(list)
      const first = text(list[0]?.id)
      setSelectedId(first)
      await loadSpec(first)
      await loadRuns(first)
      await loadHistory(first)
      setTemplates(await host.workflowTemplateList())
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setLoading(false)
    }
  }, [host, loadHistory, loadRuns, loadSpec, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const select = (id: string): void => {
    setSelectedId(id)
    setSelectedRun(null)
    setEvents([])
    setValidation(undefined)
    setNotice('')
    void loadSpec(id)
    void loadRuns(id)
    void loadHistory(id)
  }

  const save = (): void => {
    if (busy) return
    setBusy(true)
    setNotice('')
    void (async () => {
      try {
        const parsed = yaml.load(source)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('YAML 顶层必须是对象')
        }
        await host.workflowSave(parsed as Record<string, unknown>)
        await load()
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  const validate = (): void => {
    if (busy) return
    setBusy(true)
    setNotice('')
    void (async () => {
      try {
        const parsed = yaml.load(source)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('YAML 顶层必须是对象')
        }
        setValidation(await host.workflowValidate(parsed as Record<string, unknown>))
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  const remove = (): void => {
    if (busy || selectedId.length === 0) return
    if (!window.confirm(t('workflowDeleteConfirm'))) return
    setBusy(true)
    setNotice('')
    void (async () => {
      try {
        await host.workflowRemove(selectedId)
        setNotice(t('workflowDeleted'))
        setSelectedRun(null)
        setEvents([])
        setValidation(undefined)
        await load()
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  const resume = (runId: string): void => {
    if (busy) return
    setBusy(true)
    setNotice('')
    void (async () => {
      try {
        await host.workflowResume(runId)
        setNotice(t('workflowResumed'))
        await loadRuns(selectedId)
        await showRun(runId)
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  const rollback = (version: string): void => {
    if (busy || selectedId.length === 0) return
    setBusy(true)
    setNotice('')
    void (async () => {
      try {
        const workflow = await host.workflowRollback(selectedId, version)
        setNotice(t('workflowRolledBack', { version }))
        setSource(yaml.dump(workflow, { noRefs: true, lineWidth: 120 }))
        await load()
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  const showRun = async (runId: string): Promise<void> => {
    try {
      setSelectedRun(await host.workflowRunGet(runId))
      setEvents(await host.workflowRunEvents(runId))
      try {
        setCheckpoint(await host.workflowCheckpoint(runId))
      } catch {
        setCheckpoint(undefined)
      }
    } catch (cause) {
      setError(messageOf(cause, t))
    }
  }

  const run = (): void => {
    if (busy || selectedId.length === 0) return
    setBusy(true)
    void (async () => {
      try {
        const result = await host.workflowRun(selectedId, {}, props.sessionId)
        await loadRuns(selectedId)
        await showRun(result.runId)
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  const applyTemplate = (id: string): void => {
    if (busy) return
    setBusy(true)
    void (async () => {
      try {
        await host.workflowTemplateApply(id)
        await load()
      } catch (cause) {
        setError(messageOf(cause, t))
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <select
          className="wx-agent-select"
          value={selectedId}
          onChange={(event) => select(event.target.value)}
        >
          {workflows.length === 0 && <option value="">{tUi('noWorkflow')}</option>}
          {workflows.map((workflow) => (
            <option key={text(workflow.id)} value={text(workflow.id)}>
              {text(workflow.name) || text(workflow.id)}
            </option>
          ))}
        </select>
        <AgentButton label={t('workflowSave')} variant="primary" disabled={busy || loading} onClick={save} />
        <AgentButton label={t('workflowValidate')} disabled={busy || loading} onClick={validate} />
        <AgentButton label={t('workflowRun')} disabled={busy || loading || selectedId.length === 0} onClick={run} />
        <AgentButton
          label={t('workflowDelete')}
          variant="danger"
          disabled={busy || loading || selectedId.length === 0}
          onClick={remove}
        />
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      {validation !== undefined && (
        <div className="wx-agent-toolbar">
          <StatusChip
            label={validation.ok ? t('workflowValid') : t('workflowInvalid')}
            color={validation.ok ? 'var(--wx-success)' : 'var(--wx-error)'}
          />
          {validation.error !== undefined && validation.error.length > 0 && (
            <span className="wx-agent-row-meta">{validation.error}</span>
          )}
        </div>
      )}

      {workflows.length === 0 && !loading ? (
        <EmptyState text={t('workflowEmpty')} />
      ) : (
        <textarea
          className="wx-agent-field wx-agent-workflow-editor"
          value={source}
          onChange={(event) => setSource(event.target.value)}
          spellCheck={false}
        />
      )}

      <div className="wx-agent-section-head" style={{ marginTop: 12 }}>
        <Hint text={t('workflowHint')} />
      </div>
      <div className="wx-agent-card">
        {templates.length === 0 ? (
          <Hint text={t('workflowNoTemplates')} />
        ) : (
          templates.map((template) => (
            <div key={template.id} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{template.name}</span>
                <span className="wx-agent-row-meta">{template.description}</span>
              </div>
              <AgentButton label={t('workflowApply')} disabled={busy} onClick={() => applyTemplate(template.id)} />
            </div>
          ))
        )}
      </div>

      <div className="wx-agent-section-head" style={{ marginTop: 12 }}>
        <Hint text={t('workflowRunsHint')} />
      </div>
      <div className="wx-agent-card">
        {runs.length === 0 ? (
          <Hint text={t('workflowNoRuns')} />
        ) : (
          runs.map((run) => (
            <div key={text(run.runId)} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{text(run.runId)}</span>
                <span className="wx-agent-row-meta">
                  {text(run.workflowId)}
                  {typeof run.created_at === 'number' ? ` · ${formatDateTime(run.created_at * 1000)}` : ''}
                </span>
              </div>
              <StatusChip label={text(run.status)} color="var(--wx-label-tertiary)" />
              <AgentButton label={t('workflowDetail')} disabled={busy} onClick={() => void showRun(text(run.runId))} />
              {text(run.status) !== 'finished' && (
                <AgentButton
                  label={t('workflowResume')}
                  disabled={busy}
                  onClick={() => resume(text(run.runId))}
                />
              )}
            </div>
          ))
        )}
      </div>

      <div className="wx-agent-section-head" style={{ marginTop: 12 }}>
        <Hint text={t('workflowHistory')} />
      </div>
      <div className="wx-agent-card">
        {history.length === 0 ? (
          <Hint text={t('workflowHistoryEmpty')} />
        ) : (
          history
            .slice()
            .reverse()
            .map((entry) => (
              <div key={entry.version} className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">
                    {`${t('workflowVersion')} ${entry.version}`}
                  </span>
                  <span className="wx-agent-row-meta">
                    {`${t('workflowSavedAt')} ${formatDateTime(entry.saved_at * 1000)}`}
                  </span>
                </div>
                <AgentButton
                  label={t('workflowRollback')}
                  disabled={busy}
                  onClick={() => rollback(entry.version)}
                />
              </div>
            ))
        )}
      </div>

      {selectedRun !== undefined && selectedRun !== null && (
        <div className="wx-agent-card" style={{ marginTop: 12 }}>
          <div className="wx-agent-row">
            <div className="wx-agent-row-main">
              <span className="wx-agent-row-title">{text(selectedRun.runId)}</span>
              <span className="wx-agent-row-meta">
                {text(selectedRun.status)}
                {` · ${t('workflowNodes')}: ${Object.keys((selectedRun.nodes as Record<string, unknown>) ?? {}).length}`}
              </span>
            </div>
          </div>
          {checkpoint !== undefined && (
            <details className="wx-agent-approval-args" open>
              <summary>
                {t('workflowCheckpoint') +
                  (checkpoint.savedAt > 0
                    ? ' · ' + t('workflowCheckpointSavedAt') + ' ' + formatDateTime(checkpoint.savedAt)
                    : '')}
              </summary>
              <p className="wx-agent-row-meta">
                {t('workflowCheckpointCompleted') + ': ' + checkpoint.completed.length + '/' + checkpoint.total}
                {' · ' + t('workflowCheckpointPending') + ': ' + checkpoint.pending.length}
                {' · ' + t('workflowCheckpointFailed') + ': ' + checkpoint.failed.length}
              </p>
              <pre>{JSON.stringify(checkpoint, null, 2)}</pre>
            </details>
          )}
          <details className="wx-agent-approval-args">
            <summary>{t('workflowOutputs')}</summary>
            <pre>{JSON.stringify(selectedRun.outputs ?? {}, null, 2)}</pre>
          </details>
          <details className="wx-agent-approval-args">
            <summary>{t('workflowEvents')}</summary>
            <pre>{JSON.stringify(events, null, 2)}</pre>
          </details>
        </div>
      )}
    </section>
  )
}
