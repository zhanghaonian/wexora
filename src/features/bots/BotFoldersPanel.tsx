/**
 * 文件夹面板（P4）：创建 / 改名 / 删除 / 排序。
 */

import React from 'react'
import type { BotFolder, BotsHost } from './host'
import type { Translate } from './locales'
import { Button } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'

export interface BotFoldersPanelProps {
  host: BotsHost
  t: Translate
  onChanged?: () => void
}

export function BotFoldersPanel(props: BotFoldersPanelProps): React.JSX.Element {
  const { host, t, onChanged } = props
  const [folders, setFolders] = React.useState<BotFolder[]>([])
  const [name, setName] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [editing, setEditing] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState('')
  const [dragging, setDragging] = React.useState<string | null>(null)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      setFolders(await host.listFolders())
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [host])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const guard = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : String(reason))
  }

  const create = async (): Promise<void> => {
    if (name.trim().length === 0) return
    try {
      await host.createFolder(name.trim())
      setName('')
      await refresh()
      onChanged?.()
    } catch (reason) {
      guard(reason)
    }
  }

  const move = async (folder: BotFolder, direction: -1 | 1): Promise<void> => {
    const index = folders.findIndex((item) => item.id === folder.id)
    const target = index + direction
    if (index < 0 || target < 0 || target >= folders.length) return
    const next = [...folders]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    try {
      setFolders(await host.reorderFolders(next.map((entry) => entry.id)))
      onChanged?.()
    } catch (reason) {
      guard(reason)
    }
  }

  const rename = async (folder: BotFolder): Promise<void> => {
    if (draft.trim().length === 0) return
    try {
      await host.updateFolder(folder.id, { name: draft.trim() })
      setEditing(null)
      await refresh()
      onChanged?.()
    } catch (reason) {
      guard(reason)
    }
  }

  const remove = async (folder: BotFolder): Promise<void> => {
    try {
      await host.removeFolder(folder.id)
      await refresh()
      onChanged?.()
    } catch (reason) {
      guard(reason)
    }
  }

  return (
    <div className="wx-bot-panel">
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('folders')}</h4>
          <p className="wx-bot-panel-hint">{t('noFoldersHint')}</p>
        </div>
        <div className="wx-bot-panel-form">
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder={t('folderName')} aria-label={t('folderName')} />
          <div className="wx-bot-panel-form-foot">
            <Button primary disabled={name.trim().length === 0} onClick={() => void create()}>
              {t('add')}
            </Button>
          </div>
        </div>
      </section>

      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {folders.length === 0 ? <div className="wx-bot-panel-empty">{t('noFolders')}</div> : null}

      {folders.map((folder) => (
        <section
          key={folder.id}
          className="wx-bot-panel-row"
          data-dragging={dragging === folder.id ? 'true' : undefined}
          draggable={editing !== folder.id}
          onDragStart={(event) => {
            setDragging(folder.id)
            event.dataTransfer.setData('text/plain', `folder:${folder.id}`)
            event.dataTransfer.effectAllowed = 'move'
          }}
          onDragEnd={() => setDragging(null)}
          onDragOver={(event) => {
            if (dragging === null) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
          }}
          onDrop={(event) => {
            event.preventDefault()
            const sourceId = event.dataTransfer.getData('text/plain').replace(/^folder:/, '')
            setDragging(null)
            if (sourceId.length === 0 || sourceId === folder.id) return
            const ids = folders.map((entry) => entry.id)
            const from = ids.indexOf(sourceId)
            const to = ids.indexOf(folder.id)
            if (from < 0 || to < 0) return
            ids.splice(from, 1)
            ids.splice(to, 0, sourceId)
            void host
              .reorderFolders(ids)
              .then((next) => {
                setFolders(next)
                onChanged?.()
              })
              .catch((reason: unknown) => guard(reason))
          }}
        >
          <div className="wx-bot-panel-main">
            {editing === folder.id ? (
              <div className="wx-bot-panel-inline">
                <input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  aria-label={t('folderName')}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void rename(folder)
                    if (event.key === 'Escape') setEditing(null)
                  }}
                />
                <Button primary onClick={() => void rename(folder)}>{t('save')}</Button>
                <Button onClick={() => setEditing(null)}>{t('cancel')}</Button>
              </div>
            ) : (
              <div className="wx-bot-panel-title-line">
                <strong className="wx-bot-panel-name">
                  {folder.icon ? `${folder.icon} ` : ''}{folder.name}
                </strong>
              </div>
            )}
          </div>
          <div className="wx-bot-panel-actions">
            <Button onClick={() => void move(folder, -1)} ariaLabel={t('moveUp')} title={t('moveUp')}>↑</Button>
            <Button onClick={() => void move(folder, 1)} ariaLabel={t('moveDown')} title={t('moveDown')}>↓</Button>
            <Button
              onClick={() => {
                setEditing(folder.id)
                setDraft(folder.name)
              }}
            >
              {t('rename')}
            </Button>
            <Button onClick={() => void remove(folder)}>{t('remove')}</Button>
          </div>
        </section>
      ))}
    </div>
  )
}
