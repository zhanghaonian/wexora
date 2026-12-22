/**
 * 右侧面板 · 更多工具页。
 *
 * 把面板里能开的入口汇总成一页，分三组：
 *   - 面板工具：工作区文件 / 交付物 / 终端 / 浏览器；
 *   - 后台任务：`job.list` 列出 agent 起的后台命令，可看输出 / 停止；
 *   - 快捷动作：在系统浏览器打开工作区、打开会话工作区目录。
 */

import { useCallback, useEffect, useState } from 'react'
import { callPreviewRpc } from './rpc'
import {
  openBrowserTab,
  openDeliverablesTab,
  openFilesTab,
  openTerminalTab,
} from './right-panel-store'

interface ToolEntry {
  title: string
  description: string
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
  running: '运行中',
  finished: '已完成',
  failed: '失败',
  stopped: '已停止',
  timeout: '超时',
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  return new Date(seconds * 1000).toLocaleString()
}

/** 后台任务面板：列出 agent 起的后台命令，可看输出 / 停止。 */
function JobsPanel(): React.JSX.Element {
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
        <span className="wxrp-toolsSectionTitle">后台任务</span>
        <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => void load()}>
          刷新
        </button>
      </div>
      {error.length > 0 && <p className="wxrp-termHint" style={{ color: 'var(--wx-error)' }}>{error}</p>}
      {jobs === null ? (
        <div className="wxrp-filesEmpty">正在读取后台任务…</div>
      ) : jobs.length === 0 ? (
        <div className="wxrp-filesEmpty">还没有后台任务</div>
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
                {STATUS_LABEL[job.status] ?? job.status}
                {job.exit_code !== null ? ` · 退出码 ${job.exit_code}` : ''}
                {formatTime(job.finished_at).length > 0 ? ` · ${formatTime(job.finished_at)}` : ''}
              </span>
              <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => showOutput(job.id)}>
                输出
              </button>
              {job.status === 'running' && (
                <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => stop(job.id)}>
                  停止
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {output !== null && (
        <div className="wxrp-toolsOutput">
          <div className="wxrp-toolsSectionHead">
            <span className="wxrp-toolsSectionTitle">输出 · {output.id}</span>
            <button type="button" className="wxrp-termRun" onClick={() => setOutput(null)}>
              收起
            </button>
          </div>
          <pre className="wxrp-toolsPre">{output.text}</pre>
        </div>
      )}
    </div>
  )
}

export function ToolsTab({ sessionId }: { sessionId?: string }): React.JSX.Element {
  const panelEntries: ToolEntry[] = [
    {
      title: '工作区文件',
      description: '浏览会话工作区的文件',
      action: () => openFilesTab(sessionId),
    },
    {
      title: '交付物',
      description: '本会话产出的文件汇总',
      action: () => openDeliverablesTab(sessionId),
    },
    {
      title: '终端',
      description: '在会话工作区运行命令（cmd / PowerShell）',
      action: () => openTerminalTab(sessionId),
    },
    {
      title: '浏览器',
      description: '在面板内浏览网页',
      action: () => openBrowserTab(),
    },
  ]

  return (
    <div className="wxrp-toolsWrap">
      <div className="wxrp-toolsSection">
        <div className="wxrp-toolsSectionHead">
          <span className="wxrp-toolsSectionTitle">面板工具</span>
        </div>
        <div className="wxrp-toolsList">
          {panelEntries.map((entry) => (
            <button key={entry.title} type="button" className="wxrp-fileRow" onClick={entry.action}>
              <span className="wxrp-fileIcon">
                <GridIcon />
              </span>
              <span className="wxrp-fileName">{entry.title}</span>
              <span className="wxrp-fileMeta">{entry.description}</span>
            </button>
          ))}
        </div>
      </div>

      <JobsPanel />
    </div>
  )
}

function GridIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <rect x="3" y="3" width="6" height="6" rx="1.5" />
      <rect x="11" y="3" width="6" height="6" rx="1.5" />
      <rect x="3" y="11" width="6" height="6" rx="1.5" />
      <path d="M14 11v6M11 14h6" />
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
