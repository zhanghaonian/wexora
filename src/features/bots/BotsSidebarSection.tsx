/**
 * 侧栏 Bots 区：bot 行（头像 / 名字 / 状态点）+ `+` 新建。
 *
 * 点击 bot 行：取 / 建 Home Chat → 从工作区分组隐藏 → 打开会话。
 * 点行尾 `…`：打开 bots 页面并选中该 bot。
 *
 * 轮询：8s 一次，页面隐藏时暂停；请求带序号，后发结果不会被先发覆盖。
 * 通知：首次加载只记录基线，不弹「需要你」（否则每次启动都误报）。
 */

import { useT } from '../i18n-bridge'
import { BOTS_NS } from './locales'
import React from 'react'
import type { BotFolder, BotRecord, BotRoom, BotWorker } from './host'
import type { BotsSectionInjected } from './client'
import { NewBotDialog } from './NewBotDialog'
import { BotImportDialog } from './BotImportDialog'
import { openBotsPage } from './page-state'
import { openBotTab, openRoomTab } from '@/features/preview/right-panel-store'
import { avatarGlyph, avatarTint } from './visual'
import { ensureBotsCss } from './styles'
import { Modal, Button } from '@/features/plugins/components'
import { usePoll } from '@/features/shared/use-poll'
import { notifyIfBackground } from '@/features/chat/notify'

export interface BotsSidebarSectionProps extends BotsSectionInjected {}

type BotStatus = 'running' | 'idle' | 'paused' | 'first' | 'error'

function statusOf(bot: BotRecord, workers: BotWorker[] | undefined): BotStatus {
  if (bot.paused) return 'paused'
  if ((workers ?? []).some((worker) => worker.status === 'running')) return 'running'
  if ((workers ?? []).some((worker) => worker.status === 'error')) return 'error'
  if (bot.firstRun) return 'first'
  return 'idle'
}

/** 轻量输入弹层：替代 window.prompt（Electron 里 prompt 会阻塞且样式突兀）。 */
function PromptDialog(props: {
  open: boolean
  title: string
  label: string
  placeholder?: string
  confirmLabel: string
  onCancel: () => void
  onConfirm: (value: string) => void
}): React.JSX.Element {
  const [value, setValue] = React.useState('')
  React.useEffect(() => {
    if (props.open) setValue('')
  }, [props.open])
  if (!props.open) return <></>
  return (
    <Modal
      open={props.open}
      title={props.title}
      closeLabel="关闭"
      onClose={props.onCancel}
      footer={
        <>
          <Button onClick={props.onCancel}>取消</Button>
          <Button
            primary
            disabled={value.trim().length === 0}
            onClick={() => props.onConfirm(value.trim())}
          >
            {props.confirmLabel}
          </Button>
        </>
      }
    >
      <label className="wx-bots-field">
        <span>{props.label}</span>
        <input
          className="wx-bots-input"
          autoFocus
          value={value}
          placeholder={props.placeholder}
          maxLength={64}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && value.trim().length > 0) props.onConfirm(value.trim())
          }}
        />
      </label>
    </Modal>
  )
}

export function BotsSidebarSection(props: BotsSidebarSectionProps): React.JSX.Element {
  const tUi = useT(BOTS_NS);
  const { t, host, openSession, archiveSession } = props
  const [bots, setBots] = React.useState<BotRecord[]>([])
  const [needsYou, setNeedsYou] = React.useState<Record<string, number>>({})
  const [workers, setWorkers] = React.useState<Record<string, BotWorker[]>>({})
  const [rooms, setRooms] = React.useState<BotRoom[]>([])
  const [folders, setFolders] = React.useState<BotFolder[]>([])
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({})
  const [loaded, setLoaded] = React.useState(false)
  const previousNeeds = React.useRef<Record<string, number>>({})
  const firstLoad = React.useRef(true)
  const refreshSeq = React.useRef(0)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [importOpen, setImportOpen] = React.useState(false)
  const [creating, setCreating] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [prompt, setPrompt] = React.useState<null | 'room' | 'folder'>(null)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const refresh = React.useCallback(async () => {
    const seq = ++refreshSeq.current
    try {
      const value = await host.list()
      if (seq !== refreshSeq.current) return
      setBots(value.bots)
      const counts = await Promise.all(
        value.bots.map(async (bot) => {
          try {
            const next = await host.itemCounts(bot.id)
            return [bot.id, next.needsYou] as const
          } catch {
            return [bot.id, 0] as const
          }
        }),
      )
      if (seq !== refreshSeq.current) return
      const nextNeeds = Object.fromEntries(counts)
      // 首次加载只建立基线：启动时已有 needs_you 不该弹系统通知。
      // 统一走原生通知桥（支持主进程持久化总开关、免打扰、点击直达 bot、无需网页 Notification 权限）。
      if (!firstLoad.current) {
        for (const [botId, count] of Object.entries(nextNeeds)) {
          const previous = previousNeeds.current[botId] ?? 0
          if (count > previous && localStorage.getItem(`wexora.bot.notify.${botId}`) !== '0') {
            const bot = value.bots.find((item) => item.id === botId)
            void notifyIfBackground({
              title: `${bot?.name ?? 'Bot'} · 待处理`,
              body: `${count} 项等待回答`,
              category: 'bot',
              key: `bot-needs:${botId}:${count}`,
              action: { type: 'bot', botId },
            })
          }
        }
      }
      firstLoad.current = false
      previousNeeds.current = nextNeeds
      setNeedsYou(nextNeeds)
      const workerRows = await Promise.all(
        value.bots.map(async (bot) => {
          try {
            return [bot.id, await host.listWorkers(bot.id)] as const
          } catch {
            return [bot.id, []] as const
          }
        }),
      )
      if (seq !== refreshSeq.current) return
      setWorkers(Object.fromEntries(workerRows))
      try {
        const nextRooms = await host.listRooms()
        if (seq === refreshSeq.current) setRooms(nextRooms)
      } catch {
        if (seq === refreshSeq.current) setRooms([])
      }
      try {
        const nextFolders = await host.listFolders()
        if (seq === refreshSeq.current) setFolders(nextFolders)
      } catch {
        if (seq === refreshSeq.current) setFolders([])
      }
      if (seq === refreshSeq.current) setError(null)
    } catch (reason) {
      if (seq === refreshSeq.current) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (seq === refreshSeq.current) setLoaded(true)
    }
  }, [host])

  // 共享 8s 轮询；开启后台继续以便窗口最小化时「需要你」原生通知仍能触发。
  usePoll('bots-sidebar:summary', refresh, 8_000, { background: true })

  // 菜单：点外部 / Esc 关闭。
  React.useEffect(() => {
    if (!menuOpen) return undefined
    const onDown = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null
      // 点在菜单 / 触发器上都不关（触发器自己切换状态）。
      if (target?.closest('.wb-menu') != null) return
      if (target?.closest('.wb-head') != null) return
      setMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuOpen])

  const openBot = async (bot: BotRecord): Promise<void> => {
    try {
      const sessionId = await host.homeChat(bot.id)
      await archiveSession(sessionId)
      openSession(sessionId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const createBot = async (input: {
    name: string
    purpose: string
    avatar: BotRecord['avatar']
    permissionMode: BotRecord['permissionMode']
  }): Promise<void> => {
    setCreating(true)
    try {
      const created = await host.create(input)
      await archiveSession(created.homeChatSessionId)
      await refresh()
      setDialogOpen(false)
      openSession(created.homeChatSessionId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCreating(false)
    }
  }

  const createRoom = (name: string): void => {
    const hostBot = bots[0]
    if (hostBot === undefined) {
      setError('先创建一个 bot，再建群聊')
      return
    }
    void host
      .createRoom({ name, hostBotId: hostBot.id, memberBotIds: [] })
      .then((room) => openRoomTab(room.id, room.name))
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  const createFolder = (name: string): void => {
    void host
      .createFolder(name)
      .then(() => refresh())
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  const renderBot = (bot: BotRecord): React.JSX.Element => {
    const needs = needsYou[bot.id] ?? 0
    return (
      <React.Fragment key={bot.id}>
        <div
          className="wb-bot-line"
          draggable
          onDragStart={(event) => {
            event.dataTransfer.setData('text/plain', `bot:${bot.id}`)
            event.dataTransfer.effectAllowed = 'move'
          }}
        >
          <button
            type="button"
            className="wb-row"
            title={bot.purpose.length > 0 ? `${bot.name} · ${bot.purpose}` : bot.name}
            onClick={() => void openBot(bot)}
          >
            <span className="wb-avatar" data-kind={bot.avatar?.kind} style={{ background: avatarTint(bot.avatar?.color) }}>
              {avatarGlyph(bot)}
            </span>
            <span className="wb-name">{bot.name}</span>
            {needs > 0 ? (
              <span className="wb-badge" aria-label={tUi('p0ItemsNeedYou', { p0: (needs) })}>{needs}</span>
            ) : null}
            <span className="wb-dot" data-state={statusOf(bot, workers[bot.id])} />
          </button>
          <button
            type="button"
            className="wb-row-action"
            aria-label={tUi('homePanel')}
            title={tUi('homePanel')}
            onClick={() => openBotTab(bot.id, bot.name)}
          >
            ▤
          </button>
          <button
            type="button"
            className="wb-row-action"
            aria-label={t('settings')}
            title={t('settings')}
            onClick={() => openBotsPage(bot.id)}
          >
            ···
          </button>
        </div>
        {(workers[bot.id] ?? []).slice(0, 3).map((worker) => (
          <button
            key={worker.id}
            type="button"
            className="wb-worker"
            title={worker.worktree ?? worker.id}
            onClick={() => openSession(worker.sessionId)}
          >
            <span className="wb-worker-dot" data-status={worker.status} />
            <span className="wb-worker-title">{worker.title ?? worker.id}</span>
          </button>
        ))}
      </React.Fragment>
    )
  }

  const dropBot = (event: React.DragEvent, folderId?: string): void => {
    event.preventDefault()
    const data = event.dataTransfer.getData('text/plain')
    if (!data.startsWith('bot:')) return
    const botId = data.slice(4)
    void host
      .moveBotToFolder(botId, folderId)
      .then(() => refresh())
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  const dropFolder = (event: React.DragEvent, targetId: string): void => {
    event.preventDefault()
    const data = event.dataTransfer.getData('text/plain')
    if (!data.startsWith('folder:')) return
    const sourceId = data.slice(7)
    if (sourceId === targetId) return
    const next = folders.map((folder) => folder.id)
    const from = next.indexOf(sourceId)
    const to = next.indexOf(targetId)
    if (from < 0 || to < 0) return
    next.splice(from, 1)
    next.splice(to, 0, sourceId)
    void host
      .reorderFolders(next)
      .then(() => refresh())
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  const ungrouped = bots.filter(
    (bot) => bot.folderId === undefined || !folders.some((folder) => folder.id === bot.folderId),
  )

  return (
    <div className="wexora-bots-section">
      <div className="wb-head">
        <span>{t('sidebarSectionTitle')}</span>
        <span>
          <button
            type="button"
            aria-label={t('newBot')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={t('newBot')}
            onClick={() => {
              setError(null)
              setMenuOpen((value) => !value)
            }}
          >
            +
          </button>
          {menuOpen ? (
            <span className="wb-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false)
                  setDialogOpen(true)
                }}
              >
                新建 bot
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false)
                  setPrompt('room')
                }}
              >
                {tUi('newGroupChat')}</button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false)
                  setPrompt('folder')
                }}
              >
                {tUi('newFolder')}</button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false)
                  setImportOpen(true)
                }}
              >
                导入
              </button>
            </span>
          ) : null}
        </span>
      </div>
      {bots.length === 0 && loaded && error === null ? (
        <div className="wb-empty">{t('noBots')}</div>
      ) : null}
      {error !== null ? (
        <div className="wb-error" role="alert">{error}</div>
      ) : null}
      {ungrouped.length > 0 ? (
        <div
          className="wb-folder"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => dropBot(event)}
        >
          <div className="wb-folder-head">
            <span>未分组</span>
            <span className="wb-folder-count">{ungrouped.length}</span>
          </div>
          {ungrouped.map(renderBot)}
        </div>
      ) : null}
      {folders.map((folder) => {
        const rows = bots.filter((bot) => bot.folderId === folder.id)
        const badge = rows.reduce((sum, bot) => sum + (needsYou[bot.id] ?? 0), 0)
        const isCollapsed = collapsed[folder.id] === true
        return (
          <div
            key={folder.id}
            className="wb-folder"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => dropBot(event, folder.id)}
          >
            <button
              type="button"
              className="wb-folder-head"
              draggable
              aria-expanded={!isCollapsed}
              onDragStart={(event) => {
                event.dataTransfer.setData('text/plain', `folder:${folder.id}`)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => dropFolder(event, folder.id)}
              onClick={() => setCollapsed((prev) => ({ ...prev, [folder.id]: !prev[folder.id] }))}
            >
              <span className="wb-folder-toggle" aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
              <span className="wb-folder-name">{folder.icon ? `${folder.icon} ` : ''}{folder.name}</span>
              {badge > 0 ? <span className="wb-badge" aria-label={tUi('p0ItemsNeedYou', { p0: (badge) })}>{badge}</span> : null}
              <span className="wb-folder-count">{rows.length}</span>
            </button>
            {isCollapsed ? null : rows.map(renderBot)}
          </div>
        )
      })}
      {rooms.length > 0 ? (
        <div className="wb-rooms">
          <div className="wb-rooms-head">群聊</div>
          {rooms.map((room) => (
            <button
              key={room.id}
              type="button"
              className="wb-room"
              onClick={() => openRoomTab(room.id, room.name)}
            >
              <span className="wb-room-icon" aria-hidden="true">◍</span>
              <span className="wb-room-name">{room.name}</span>
            </button>
          ))}
        </div>
      ) : null}
      <NewBotDialog
        open={dialogOpen}
        creating={creating}
        t={t}
        host={host}
        error={error}
        onClose={() => {
          setError(null)
          setDialogOpen(false)
        }}
        onCreate={createBot}
      />
      <BotImportDialog
        open={importOpen}
        host={host}
        t={t}
        onClose={() => setImportOpen(false)}
        onImported={(botId) => {
          setDialogOpen(false)
          void refresh()
          void openBotsPage(botId)
        }}
      />
      <PromptDialog
        open={prompt !== null}
        title={prompt === 'room' ? tUi('newGroupChat') : tUi('newFolder')}
        label={prompt === 'room' ? tUi('groupName') : tUi('folderName2')}
        confirmLabel="创建"
        onCancel={() => setPrompt(null)}
        onConfirm={(value) => {
          const kind = prompt
          setPrompt(null)
          if (kind === 'room') createRoom(value)
          else createFolder(value)
        }}
      />
    </div>
  )
}
