/**
 * 右侧面板 · 更多工具页。
 *
 * 把面板里能开的入口汇总成一页，分三组：
 *   - 面板工具：工作区文件 / 交付物 / 终端 / 浏览器；
 *   - 后台任务：`job.list` 列出 agent 起的后台命令，可看输出 / 停止；
 *   - 快捷动作：在系统浏览器打开工作区、打开会话工作区目录。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React, { useCallback, useEffect, useState } from 'react'
import { callPreviewRpc } from './rpc'
import {
  openBrowserTab,
  openChangesTab,
  openDeliverablesTab,
  openFilesTab,
  openOutlineTab,
  openTerminalTab,
} from './right-panel-store'

interface ToolEntry {
  title: string
  description: string
  icon: React.JSX.Element
  action: () => void
}

interface JobRow {
  id: string
  name: string
  command: string
  status: string
  exit_code: number | null
  created_at: number
  finished_at: number
}

const STATUS_LABEL: Record<string, string> = {
  running: 'running2',
  finished: 'completed',
  failed: 'failed',
  stopped: 'stopped',
  timeout: 'timedOut',
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  return new Date(seconds * 1000).toLocaleString()
}

/** 后台任务面板：列出 agent 起的后台命令，可看输出 / 停止。 */
function JobsPanel(): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const [jobs, setJobs] = useState<JobRow[] | null>(null)
  const [error, setError] = useState('')
  const [output, setOutput] = useState<{ id: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      const value = await callPreviewRpc<{ jobs?: JobRow[] }>('job.list', { includeFinished: true })
      setJobs(value.jobs ?? [])
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setJobs([])
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const showOutput = (id: string): void => {
    setBusy(true)
    void callPreviewRpc<{ text?: string }>('job.output', { id, tailBytes: 20000 })
      .then((value) => setOutput({ id, text: value.text ?? '(无输出)' }))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }

  const stop = (id: string): void => {
    setBusy(true)
    void callPreviewRpc<{ stopped?: boolean }>('job.stop', { id, force: true })
      .then(() => load())
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setBusy(false))
  }

  return (
    <div className="wxrp-toolsSection">
      <div className="wxrp-toolsSectionHead">
        <span className="wxrp-toolsSectionTitle">{tUi('backgroundJobs')}</span>
        <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => void load()}>
          {tUi('refresh')}</button>
      </div>
      {error.length > 0 && <p className="wxrp-termHint" style={{ color: 'var(--wx-error)' }}>{error}</p>}
      {jobs === null ? (
        <div className="wxrp-filesEmpty">{tUi('loadingBackgroundJobs')}</div>
      ) : jobs.length === 0 ? (
        <div className="wxrp-filesEmpty">{tUi('noBackgroundJobsYet')}</div>
      ) : (
        <div className="wxrp-toolsList">
          {jobs.map((job) => (
            <div key={job.id} className="wxrp-fileRow" data-static="">
              <span className="wxrp-fileIcon">
                <JobIcon />
              </span>
              <span className="wxrp-fileName" title={job.command}>
                {job.name || job.id}
              </span>
              <span className="wxrp-fileMeta">
                {STATUS_LABEL[job.status] ? tUi(STATUS_LABEL[job.status]) : job.status}
                {job.exit_code !== null ? ` · 退出码 ${job.exit_code}` : ''}
                {formatTime(job.finished_at).length > 0 ? ` · ${formatTime(job.finished_at)}` : ''}
              </span>
              <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => showOutput(job.id)}>
                {tUi('output')}</button>
              {job.status === 'running' && (
                <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => stop(job.id)}>
                  {tUi('stop')}</button>
              )}
            </div>
          ))}
        </div>
      )}
      {output !== null && (
        <div className="wxrp-toolsOutput">
          <div className="wxrp-toolsSectionHead">
            <span className="wxrp-toolsSectionTitle">{tUi('output2')}{' '}{output.id}</span>
            <button type="button" className="wxrp-termRun" onClick={() => setOutput(null)}>
              {tUi('collapse2')}</button>
          </div>
          <pre className="wxrp-toolsPre">{output.text}</pre>
        </div>
      )}
    </div>
  )
}

export function ToolsTab({ sessionId }: { sessionId?: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const panelEntries: ToolEntry[] = [
    {
      title: tUi('workspaceFiles'),
      description: tUi('browseFilesInTheSession'),
      icon: <FolderToolIcon />,
      action: () => openFilesTab(sessionId),
    },
    {
      title: tUi('deliverables'),
      description: tUi('summaryOfFilesProducedIn'),
      icon: <DeliverToolIcon />,
      action: () => openDeliverablesTab(sessionId),
    },
    {
      title: tUi('conversationOutline'),
      description: tUi('jumpToPromptsAndView'),
      icon: <OutlineToolIcon />,
      action: () => openOutlineTab(sessionId),
    },
    {
      title: tUi('changesReviewTitle'),
      description: tUi('changesReviewDesc'),
      icon: <DiffToolIcon />,
      action: () => openChangesTab(sessionId),
    },
    {
      title: tUi('terminal'),
      description: tUi('runCommandsInSessionWorkspace'),
      icon: <JobIcon />,
      action: () => openTerminalTab(sessionId),
    },
    {
      title: tUi('browser'),
      description: tUi('browseWebPagesInsideThe'),
      icon: <GlobeToolIcon />,
      action: () => openBrowserTab(),
    },
  ]

  return (
    <div className="wxrp-toolsWrap">
      <div className="wxrp-toolsSection">
        <div className="wxrp-toolsSectionHead">
          <span className="wxrp-toolsSectionTitle">{tUi('panelTools')}</span>
        </div>
        <div className="wxrp-toolsList wxrp-toolsList--cards">
          {panelEntries.map((entry) => (
            <button key={entry.title} type="button" className="wxrp-guideEntry" onClick={entry.action}>
              <span className="wxrp-guideEntryIcon">{entry.icon}</span>
              <span className="wxrp-guideEntryText">
                <span className="wxrp-guideEntryTitle">{entry.title}</span>
                <span className="wxrp-guideEntryDescription" title={entry.description}>{entry.description}</span>
              </span>
              <svg className="wxrp-toolsEntryChevron" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6 3.5 10.5 8 6 12.5" />
              </svg>
            </button>
          ))}
        </div>
      </div>

      <JobsPanel />
    </div>
  )
}


function FolderToolIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.6 1.8h6.3a1.5 1.5 0 0 1 1.5 1.5v7.2a1.5 1.5 0 0 1-1.5 1.5h-11a1.5 1.5 0 0 1-1.5-1.5V5.5Z" />
    </svg>
  )
}

function DeliverToolIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 2.8h6.5L16 7.3v8.9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1Z" />
      <path d="M11 3v4.5h4.5M7.2 12.2l1.8 1.8 3.6-3.6" />
    </svg>
  )
}

function OutlineToolIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <circle cx="3.6" cy="5.2" r="1" fill="currentColor" stroke="none" />
      <circle cx="3.6" cy="10" r="1" fill="currentColor" stroke="none" />
      <circle cx="3.6" cy="14.8" r="1" fill="currentColor" stroke="none" />
      <path d="M7 5.2h9.5M7 10h9.5M7 14.8h9.5" />
    </svg>
  )
}

function DiffToolIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <circle cx="6" cy="5" r="2" />
      <circle cx="14" cy="15" r="2" />
      <path d="M6 7v5a3 3 0 0 0 3 3h3M14 13V8a3 3 0 0 0-3-3H8" />
    </svg>
  )
}

function GlobeToolIcon(): React.JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
      <circle cx="10" cy="10" r="7.2" />
      <path d="M2.8 10h14.4M10 2.8c2.2 2 3.2 4.4 3.2 7.2s-1 5.2-3.2 7.2c-2.2-2-3.2-4.4-3.2-7.2s1-5.2 3.2-7.2Z" />
    </svg>
  )
}

function JobIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="4" width="15" height="12" rx="2" />
      <path d="M5.5 8.5l2 1.5-2 1.5" />
      <path d="M10 12h4" />
    </svg>
  )
}
