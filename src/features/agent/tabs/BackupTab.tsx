/**
 * 智能体页 · 备份标签页（P0-18）。
 *
 * 创建 / 列出 / 恢复 / 删除 `<dataDir>/backups/<id>`。恢复前服务端会自动
 * 打一份「恢复前」快照；插件目录默认不备份，需要时勾选。
 */

import React from 'react'
import type { AgentHost, BackupSummary } from '../host'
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

export interface BackupTabProps {
  host: AgentHost
  t: Translate
}

function formatTime(timestamp: number): string {
  try {
    return formatDateTime(timestamp)
  } catch {
    return ''
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function BackupTab(props: BackupTabProps): React.ReactNode {
  const { host, t } = props
  const [rows, setRows] = React.useState<BackupSummary[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [label, setLabel] = React.useState('')
  const [includePlugins, setIncludePlugins] = React.useState(false)
  const [includeCredentials, setIncludeCredentials] = React.useState(true)

  const load = React.useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      setRows(await host.backupList())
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

  const create = (): void => {
    void run(async () => {
      await host.backupCreate(label.trim().length === 0 ? undefined : label.trim(), includePlugins, includeCredentials)
      setLabel('')
    })
  }

  const restore = (id: string): void => {
    if (!window.confirm(t('backupRestoreConfirm'))) return
    void run(async () => {
      await host.backupRestore(id, includePlugins, includeCredentials)
    })
  }

  const remove = (id: string): void => {
    if (!window.confirm(t('backupRemoveConfirm'))) return
    void run(async () => {
      await host.backupRemove(id)
    })
  }

  return (
    <section className="wx-agent-section">
      <div className="wx-agent-section-head">
        <input
          className="wx-agent-input"
          placeholder={t('backupLabel')}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
        <label className="wx-agent-backup-check">
          <input
            type="checkbox"
            checked={includePlugins}
            onChange={(event) => setIncludePlugins(event.target.checked)}
          />
          {t('backupIncludePlugins')}
        </label>
        <label className="wx-agent-backup-check">
          <input
            type="checkbox"
            checked={includeCredentials}
            onChange={(event) => setIncludeCredentials(event.target.checked)}
          />
          {t('backupIncludeCredentials')}
        </label>
        <AgentButton label={t('backupCreate')} disabled={busy || loading} onClick={create} />
        <AgentButton label={t('refresh')} disabled={loading} onClick={() => void load()} />
      </div>

      {includeCredentials && <Hint text={t('backupCredentialsHint')} />}
      <ErrorText text={error} />

      {rows.length === 0 ? (
        loading ? <Hint text={t('loading')} /> : <EmptyState text={t('backupEmpty')} />
      ) : (
        <div className="wx-agent-card">
          {rows.map((row) => (
            <div key={row.id} className="wx-agent-row">
              <div className="wx-agent-row-main">
                <span className="wx-agent-row-title">
                  {row.label.length > 0 ? row.label : row.id}
                </span>
                <span className="wx-agent-row-meta">
                  {row.id}
                  {` · ${formatTime(row.createdAt)}`}
                  {` · ${formatBytes(row.bytes)}`}
                  {` · ${row.files} ${t('backupFiles')}`}
                  {row.includePlugins ? ` · ${t('backupWithPlugins')}` : ''}
                </span>
              </div>
              <StatusChip label={row.includePlugins ? t('backupWithPlugins') : t('backupConfigOnly')} color="var(--wx-label-tertiary)" />
              <AgentButton label={t('backupRestore')} disabled={busy} onClick={() => restore(row.id)} />
              <AgentButton label={t('backupRemove')} variant="danger" disabled={busy} onClick={() => remove(row.id)} />
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
