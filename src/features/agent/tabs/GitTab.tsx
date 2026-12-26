/**
 * 智能体页 · 版本（P0-3）。
 *
 * git 安全网之前只有工具面（agent 能调 `git_checkpoint` / `git_restore`），
 * 用户没有入口——改乱了代码只能自己记得去敲命令。
 *
 * 这里给一个读 + 写的 UI：
 *   - 当前分支 / 与上游的领先落后 / 改动文件列表；
 *   - 「打快照」记录当前 HEAD；
 *   - 选中改动文件 → 「恢复」回到 HEAD（或指定 ref）；
 *   - 最近提交列表。
 */
import { useT } from '../../i18n-bridge'
import { AGENT_NS } from '../locales'
import React from 'react'
import type { AgentHost } from '../host'
import { AgentButton, EmptyState, ErrorText, Hint, StatusChip, messageOf, type Translate } from './shared'
import { formatDateTime } from './format'

interface StatusEntry {
  code: string
  path: string
  staged: boolean
}

interface LogEntry {
  hash: string
  shortHash: string
  author: string
  time: number
  subject: string
}

export function GitTab(props: { host: AgentHost; t: Translate; sessionId: string | undefined }): React.ReactNode {
  const tUi = useT(AGENT_NS);
  const { host, t, sessionId } = props
  const [status, setStatus] = React.useState<Awaited<ReturnType<AgentHost['gitStatus']>> | undefined>(undefined)
  const [log, setLog] = React.useState<LogEntry[]>([])
  const [diff, setDiff] = React.useState('')
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [selected, setSelected] = React.useState<string[]>([])

  const load = React.useCallback(async (): Promise<void> => {
    if (sessionId === undefined) {
      setStatus({ available: false, reason: 'no-session' })
      return
    }
    try {
      const [nextStatus, nextLog] = await Promise.all([host.gitStatus(), host.gitLog(20)])
      setStatus(nextStatus)
      setLog(nextLog.entries ?? [])
      setError('')
    } catch (cause) {
      setError(messageOf(cause, t))
    }
  }, [host, sessionId, t])

  React.useEffect(() => {
    void load()
  }, [load])

  const showDiff = async (path: string): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const result = await host.gitDiff(path)
      setDiff(result.diff ?? '（没有差异）')
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  const checkpoint = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const created = await host.gitCheckpoint(`ui-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`)
      setNotice(created === undefined ? '打快照失败' : `已记录快照 ${created.ref} → ${created.hash.slice(0, 8)}`)
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  const restore = async (): Promise<void> => {
    if (selected.length === 0) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const restored = await host.gitRestore(selected)
      setNotice(`已恢复 ${restored.length} 个文件到 HEAD`)
      setSelected([])
      await load()
    } catch (cause) {
      setError(messageOf(cause, t))
    } finally {
      setBusy(false)
    }
  }

  if (sessionId === undefined) {
    return (
      <section className="wx-agent-section">
        <Hint text="先新建或选择一个会话，才能查看版本。" />
      </section>
    )
  }

  const available = status?.available === true
  const reason = status?.reason

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <Hint text="git 安全网：打快照记录当前 HEAD，改乱了可以一键恢复。" />
        <AgentButton label={t('refresh')} disabled={busy} onClick={() => void load()} />
      </div>

      <ErrorText text={error} />
      {notice.length > 0 && <p className="wx-agent-notice">{notice}</p>}

      {!available ? (
        <EmptyState
          text={
            reason === 'not-a-repo'
              ? tUi('currentWorkspaceIsNotA')
              : tUi('currentSessionHasNoWorkspace')
          }
        />
      ) : (
        <>
          <div className="wx-agent-card">
            <div className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">{tUi('branch')}{' '}{status?.branch ?? tUi('unknown')}</span>
                <span className="wx-agent-row-meta">
                  {status?.dirty === true
                    ? `${status.entries?.length ?? 0} 个文件有改动`
                    : tUi('workingTreeClean')}
                  {status?.ahead !== undefined && status.ahead > 0 ? ` · 领先 ${status.ahead}` : ''}
                  {status?.behind !== undefined && status.behind > 0 ? ` · 落后 ${status.behind}` : ''}
                </span>
              </div>
              <StatusChip
                color={status?.dirty === true ? 'warn' : 'ok'}
                label={status?.dirty === true ? tUi('modified') : tUi('clean')}
              />
            </div>
            <div className="wx-agent-row" style={{ marginTop: 8 }}>
              <div className="wx-agent-row-main">
                <AgentButton label={tUi('snapshot')} disabled={busy} onClick={() => void checkpoint()} />
                <AgentButton
                  label={tUi('restoreSelectedP0', { p0: (selected.length) })}
                  variant="danger"
                  disabled={busy || selected.length === 0}
                  onClick={() => void restore()}
                />
              </div>
            </div>
          </div>

          {(status?.entries ?? []).length === 0 ? (
            <EmptyState text="没有改动" />
          ) : (
            <div className="wx-agent-card">
              {(status?.entries ?? []).map((entry: StatusEntry) => {
                const checked = selected.includes(entry.path)
                return (
                  <div key={entry.path} className="wx-agent-row">
                    <label className="wx-agent-row-main" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelected((current) =>
                            current.includes(entry.path)
                              ? current.filter((item) => item !== entry.path)
                              : [...current, entry.path],
                          )
                        }
                      />
                      <span className="wx-agent-row-title">{entry.path}</span>
                      <span className="wx-agent-row-meta">
                        {entry.code}
                        {entry.staged ? tUi('staged') : ''}
                      </span>
                    </label>
                    <AgentButton label={tUi('viewDiff')} disabled={busy} onClick={() => void showDiff(entry.path)} />
                  </div>
                )
              })}
            </div>
          )}

          {diff.length > 0 && (
            <div className="wx-agent-card">
              <div className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">{tUi('diff')}</span>
                </div>
              </div>
              <pre
                style={{
                  margin: '8px 0 0',
                  maxHeight: 320,
                  overflow: 'auto',
                  fontSize: 12,
                  lineHeight: 1.55,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                }}
              >
                {diff}
              </pre>
            </div>
          )}

          {log.length > 0 && (
            <div className="wx-agent-card">
              <div className="wx-agent-row">
                <div className="wx-agent-row-main">
                  <span className="wx-agent-row-title">{tUi('recentCommits')}</span>
                </div>
              </div>
              {log.map((entry) => (
                <div key={entry.hash} className="wx-agent-row">
                  <div className="wx-agent-row-main">
                    <span className="wx-agent-row-title">{entry.subject}</span>
                    <span className="wx-agent-row-meta">
                      {entry.shortHash} · {entry.author} · {formatDateTime(entry.time)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}