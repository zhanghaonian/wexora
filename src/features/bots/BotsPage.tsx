/**
 * 「机器人」页：bot 列表 + 详情（通用 / 记忆 / 自动化 / 连接器 / 成员 /
 * workers / 群聊 / 文件夹 / 用量 / 审计）。
 *
 * 视觉对齐「插件」页：页头 + 卡片列表 + 详情卡；颜色全部走 `--wx-*`，
 * 圆角 12、1px `--wx-border-l2`、14–16px padding、14/22 标题、12/18 说明。
 *
 * 数据来自 `bot.*` RPC（见 host.ts）。改名 / 头像 / 职责 / 权限即时保存；
 * SOUL.md / MEMORY.md 是 bot home 里的真实文件，保存即写盘。
 */

import { useT } from '../i18n-bridge'
import { BOTS_NS } from './locales'
import React from 'react'
import type { BotFolder, BotPermissionMode, BotRecord, BotSearchResult } from './host'
import type { BotsSectionInjected } from './client'
import { getSelectedBotId, setSelectedBotId, subscribeSelectedBot } from './page-state'
import { Button, IconTile, Modal, Switch, Tag } from '@/features/plugins/components'
import { BotAutomationsPanel } from './BotAutomationsPanel'
import { BotConnectorsPanel } from './BotConnectorsPanel'
import { BotMembersPanel } from './BotMembersPanel'
import { BotWorkersPanel } from './BotWorkersPanel'
import { BotRoomsPanel } from './BotRoomsPanel'
import { BotImportDialog } from './BotImportDialog'
import { BotFoldersPanel } from './BotFoldersPanel'
import { BotUsagePanel } from './BotUsagePanel'
import { BotAuditPanel } from './BotAuditPanel'
import { NewBotDialog } from './NewBotDialog'
import {
  AVATAR_COLORS,
  avatarGlyph,
  avatarTint,
  formatDateTime,
} from './visual'
import { ensureBotsCss } from './styles'

type TabId =
  | 'general'
  | 'memory'
  | 'automations'
  | 'connectors'
  | 'members'
  | 'workers'
  | 'rooms'
  | 'folders'
  | 'usage'
  | 'audit'

type BotsKey = Parameters<BotsSectionInjected['t']>[0]

const TABS: Array<{ id: TabId; key: BotsKey }> = [
  { id: 'general', key: 'general' },
  { id: 'memory', key: 'memory' },
  { id: 'automations', key: 'automations' },
  { id: 'connectors', key: 'connectors' },
  { id: 'members', key: 'members' },
  { id: 'workers', key: 'workers' },
  { id: 'rooms', key: 'rooms' },
  { id: 'folders', key: 'folders' },
  { id: 'usage', key: 'usage' },
  { id: 'audit', key: 'audit' },
]

const PERMISSION_LABEL: Record<BotPermissionMode, BotsKey> = {
  default: 'permissionDefault',
  'read-only': 'permissionReadOnly',
  'workspace-write': 'permissionWorkspaceWrite',
  'danger-full-access': 'permissionDanger',
}

const UNGROUPED = '__ungrouped__'

const ITEM_STATUS_LABEL: Record<string, string> = {
  planned: 'planned',
  working: 'inProgress',
  waiting: 'waitingOnExternal',
  needs_you: 'needsYou2',
  done: 'done',
  canceled: 'canceled',
}

interface Group {
  key: string
  name: string
  icon?: string
  rows: BotRecord[]
}

function groupBots(bots: BotRecord[], folders: BotFolder[], ungroupedLabel: string): Group[] {
  const groups: Group[] = []
  for (const folder of folders) {
    const rows = bots.filter((bot) => bot.folderId === folder.id)
    if (rows.length > 0) groups.push({ key: folder.id, name: folder.name, icon: folder.icon, rows })
  }
  const ungrouped = bots.filter(
    (bot) => bot.folderId === undefined || !folders.some((folder) => folder.id === bot.folderId),
  )
  if (ungrouped.length > 0) groups.push({ key: UNGROUPED, name: ungroupedLabel, rows: ungrouped })
  return groups
}

export function BotsPage(props: BotsSectionInjected): React.JSX.Element {
  const { t, host, openSession, archiveSession } = props
  const [bots, setBots] = React.useState<BotRecord[]>([])
  const [folders, setFolders] = React.useState<BotFolder[]>([])
  const [loaded, setLoaded] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [tab, setTab] = React.useState<TabId>('general')
  const [creating, setCreating] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [deleteHome, setDeleteHome] = React.useState(false)
  const [importOpen, setImportOpen] = React.useState(false)
  const [newBotOpen, setNewBotOpen] = React.useState(false)
  const [confirmBot, setConfirmBot] = React.useState<BotRecord | null>(null)
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState<BotSearchResult | null>(null)
  const selectedId = React.useSyncExternalStore(subscribeSelectedBot, getSelectedBotId, getSelectedBotId)
  // 样式只在域入口注入一次；组件挂载时兜底（页面可能被直接打开）。
  React.useEffect(() => {
    ensureBotsCss()
  }, [])
  // 通知条定时器：卸载时清掉，避免 setState on unmounted。
  const noticeTimer = React.useRef<number | null>(null)
  React.useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
    },
    [],
  )
  // 刷新竞态：后发请求覆盖先发结果会让列表闪回旧数据。
  const refreshSeq = React.useRef(0)

  const refresh = React.useCallback(async () => {
    const seq = ++refreshSeq.current
    try {
      const value = await host.list()
      if (seq !== refreshSeq.current) return
      setBots(value.bots)
      setFolders(value.folders)
      setError(null)
      const current = getSelectedBotId()
      if (
        (current === undefined || !value.bots.some((bot) => bot.id === current)) &&
        value.bots.length > 0
      ) {
        setSelectedBotId(value.bots[0]!.id)
      }
    } catch (reason) {
      if (seq !== refreshSeq.current) return
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (seq === refreshSeq.current) setLoaded(true)
    }
  }, [host])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  React.useEffect(() => {
    const trimmed = query.trim()
    if (trimmed.length === 0) {
      setResults(null)
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      void host
        .search(trimmed)
        .then((value) => {
          if (alive) setResults(value)
        })
        .catch(() => undefined)
    }, 300)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [query, host])

  const selected = bots.find((bot) => bot.id === selectedId) ?? bots[0]
  const folderName =
    selected?.folderId === undefined
      ? undefined
      : folders.find((folder) => folder.id === selected.folderId)?.name
  const groups = React.useMemo(
    () => groupBots(bots, folders, t('ungrouped')),
    [bots, folders, t],
  )

  const flash = (message: string): void => {
    setNotice(message)
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null
      setNotice(null)
    }, 4000)
  }

  const openHome = async (bot: BotRecord): Promise<void> => {
    try {
      const sessionId = await host.homeChat(bot.id)
      await archiveSession(sessionId)
      openSession(sessionId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const newChat = async (bot: BotRecord): Promise<void> => {
    try {
      const sessionId = await host.newChat(bot.id)
      await archiveSession(sessionId)
      openSession(sessionId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const duplicate = async (bot: BotRecord): Promise<void> => {
    try {
      const created = await host.duplicate(bot.id)
      setSelectedBotId(created.bot.id)
      await archiveSession(created.homeChatSessionId)
      await refresh()
      flash(`${t('duplicate')} · ${created.bot.name}`)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const togglePause = async (bot: BotRecord): Promise<void> => {
    try {
      const next = bot.paused ? await host.resume(bot.id) : await host.pause(bot.id)
      setBots((prev) => prev.map((item) => (item.id === next.id ? next : item)))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const remove = async (bot: BotRecord): Promise<void> => {
    setDeleting(true)
    try {
      await host.remove(bot.id, deleteHome)
      setSelectedBotId(undefined)
      setDeleteHome(false)
      setConfirmBot(null)
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setDeleting(false)
    }
  }

  const createBot = async (input: {
    name: string
    purpose: string
    avatar: BotRecord['avatar']
    permissionMode: BotPermissionMode
    templateId?: string
  }): Promise<void> => {
    setCreating(true)
    try {
      const created = await host.create(input)
      await archiveSession(created.homeChatSessionId)
      setSelectedBotId(created.bot.id)
      setError(null)
      await refresh()
      setNewBotOpen(false)
      openSession(created.homeChatSessionId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="wx-bots-page">
      <header className="wx-bots-head">
        <div className="wx-bots-head-text">
          <h1 className="wx-bots-title">{t('title')}</h1>
          <p className="wx-bots-subtitle">{t('subtitle')}</p>
        </div>
        <div className="wx-bots-head-actions">
          <Button onClick={() => setImportOpen(true)}>{t('import')}</Button>
          <Button onClick={() => void refresh()}>{t('refresh')}</Button>
          <Button primary onClick={() => setNewBotOpen(true)}>{t('newBot')}</Button>
        </div>
      </header>

      {error !== null ? <p className="wx-bots-error">{error}</p> : null}
      {notice !== null ? <p className="wx-bots-notice">{notice}</p> : null}

      {bots.length === 0 && loaded ? (
        <div className="wx-bots-empty-state">
          <IconTile glyph="🤖" name="bot" size={48} />
          <h2>{error !== null ? t('error') : t('noBots')}</h2>
          <p>{error ?? t('noBotsHint')}</p>
          {error !== null ? (
            <Button onClick={() => void refresh()}>{t('refresh')}</Button>
          ) : (
            <Button primary onClick={() => setNewBotOpen(true)}>{t('newBot')}</Button>
          )}
        </div>
      ) : (
        <div className="wx-bots-body">
          <aside className="wx-bots-list">
            <div className="wx-bots-list-search">
              <input
                className="wx-bots-search-input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('searchPlaceholder')}
                aria-label={t('searchPlaceholder')}
              />
            </div>
            <div className="wx-bots-groups">
              {results !== null ? (
                <SearchResults
                  results={results}
                  t={t}
                  onSelectBot={(botId) => {
                    setSelectedBotId(botId)
                    setQuery('')
                  }}
                  onOpenChat={openSession}
                />
              ) : groups.length === 0 ? (
                <div className="wx-bots-empty">{loaded ? t('noBots') : '…'}</div>
              ) : (
                groups.map((group) => (
                  <div key={group.key} className="wx-bots-group">
                    <div className="wx-bots-group-head">
                      <span className="wx-bots-group-name">{group.name}</span>
                      <span className="wx-bots-group-count">{group.rows.length}</span>
                    </div>
                    {group.rows.map((bot) => (
                      <BotRow
                        key={bot.id}
                        bot={bot}
                        t={t}
                        active={bot.id === selected?.id}
                        onClick={() => setSelectedBotId(bot.id)}
                      />
                    ))}
                  </div>
                ))
              )}
            </div>
          </aside>

          <section className="wx-bots-detail">
            {selected === undefined ? (
              <div className="wx-bots-empty-state">
                <p>{t('selectBot')}</p>
              </div>
            ) : (
              <>
                <div className="wx-bots-hero">
                  <span className="wx-bots-avatar-lg">
                    <IconTile
                      glyph={avatarGlyph(selected)}
                      name={selected.name}
                      size={48}
                      tint={avatarTint(selected.avatar?.color)}
                    />
                  </span>
                  <div className="wx-bots-hero-main">
                    <h2 className="wx-bots-hero-name">{selected.name}</h2>
                    <p className="wx-bots-hero-purpose">
                      {selected.purpose.length > 0 ? selected.purpose : t('subtitle')}
                    </p>
                    <div className="wx-bots-hero-tags">
                      {selected.paused ? (
                        <span className="wx-bots-tag-warn"><Tag>{t('paused')}</Tag></span>
                      ) : null}
                      {selected.firstRun ? <Tag beta>{t('firstRun')}</Tag> : null}
                      <Tag>{t(PERMISSION_LABEL[selected.permissionMode])}</Tag>
                      <Tag>{folderName ?? selected.folder}</Tag>
                    </div>
                  </div>
                  <div className="wx-bots-hero-actions">
                    <Button primary onClick={() => void openHome(selected)}>{t('openHome')}</Button>
                    <Button onClick={() => void newChat(selected)}>{t('newChat')}</Button>
                    <Button onClick={() => void duplicate(selected)}>{t('duplicate')}</Button>
                    <Button onClick={() => void togglePause(selected)}>
                      {selected.paused ? t('resume') : t('pause')}
                    </Button>
                  </div>
                </div>

                <div
                  className="wx-bots-tabs"
                  role="tablist"
                  aria-label={t('title')}
                  onKeyDown={(event) => {
                    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
                    if (!keys.includes(event.key)) return
                    event.preventDefault()
                    const index = TABS.findIndex((item) => item.id === tab)
                    let next = index
                    if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length
                    else if (event.key === 'ArrowRight') next = (index + 1) % TABS.length
                    else if (event.key === 'Home') next = 0
                    else next = TABS.length - 1
                    setTab(TABS[next]!.id)
                    const list = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                    list[next]?.focus()
                  }}
                >
                  {TABS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={tab === item.id}
                      tabIndex={tab === item.id ? 0 : -1}
                      className="wx-bots-tab"
                      data-active={tab === item.id}
                      onClick={() => setTab(item.id)}
                    >
                      {t(item.key)}
                    </button>
                  ))}
                </div>

                {tab === 'general' ? (
                  <GeneralTab
                    key={selected.id}
                    bot={selected}
                    t={t}
                    host={host}
                    folders={folders}
                    onSaved={(bot) => {
                      setBots((prev) => prev.map((item) => (item.id === bot.id ? bot : item)))
                    }}
                  />
                ) : null}
                {tab === 'memory' ? <MemoryTab key={selected.id} bot={selected} t={t} host={host} /> : null}
                {tab === 'automations' ? (
                  <BotAutomationsPanel key={selected.id} botId={selected.id} host={host} t={t} />
                ) : null}
                {tab === 'connectors' ? (
                  <BotConnectorsPanel key={selected.id} botId={selected.id} host={host} t={t} />
                ) : null}
                {tab === 'members' ? (
                  <BotMembersPanel key={selected.id} botId={selected.id} host={host} t={t} />
                ) : null}
                {tab === 'workers' ? (
                  <BotWorkersPanel
                    key={selected.id}
                    botId={selected.id}
                    host={host}
                    t={t}
                    openSession={openSession}
                  />
                ) : null}
                {tab === 'rooms' ? (
                  <BotRoomsPanel key={selected.id} botId={selected.id} host={host} t={t} />
                ) : null}
                {tab === 'folders' ? (
                  <BotFoldersPanel host={host} t={t} onChanged={() => void refresh()} />
                ) : null}
                {tab === 'usage' ? <BotUsagePanel botId={selected.id} host={host} t={t} /> : null}
                {tab === 'audit' ? <BotAuditPanel botId={selected.id} host={host} t={t} /> : null}

                <section className="wx-bots-card wx-bots-danger">
                  <div className="wx-bots-danger-text">
                    <h4 className="wx-bots-card-title">{t('dangerTitle')}</h4>
                    <p className="wx-bots-card-hint">{t('dangerHint')}</p>
                  </div>
                  <button
                    type="button"
                    className="wx-button wx-bots-danger-btn"
                    onClick={() => setConfirmBot(selected)}
                  >
                    {t('delete')}
                  </button>
                </section>
              </>
            )}
          </section>
        </div>
      )}

      <NewBotDialog
        open={newBotOpen}
        creating={creating}
        t={t}
        host={host}
        error={error}
        onClose={() => {
          setError(null)
          setNewBotOpen(false)
        }}
        onCreate={createBot}
      />
      <BotImportDialog
        open={importOpen}
        host={host}
        t={t}
        onClose={() => setImportOpen(false)}
        onImported={(botId) => {
          setSelectedBotId(botId)
          void refresh()
        }}
      />
      <Modal
        open={confirmBot !== null}
        title={t('deleteTitle')}
        closeLabel={t('close')}
        onClose={() => setConfirmBot(null)}
        footer={
          <>
            <Button onClick={() => setConfirmBot(null)}>{t('cancel')}</Button>
            <button
              type="button"
              className="wx-button wx-bots-danger-btn"
              disabled={deleting || confirmBot === null}
              onClick={() => {
                if (confirmBot !== null) void remove(confirmBot)
              }}
            >
              {deleting ? t('deleting') : t('delete')}
            </button>
          </>
        }
      >
        <p className="wx-bots-hint">{t('deleteBody')}</p>
        <label className="wx-bots-switch-row">
          <Switch checked={deleteHome} onChange={setDeleteHome} label={t('deleteHome')} />
          <span>{t('deleteHome')}</span>
        </label>
      </Modal>
    </div>
  )
}

function BotRow(props: {
  bot: BotRecord
  t: BotsSectionInjected['t']
  active: boolean
  onClick: () => void
}): React.JSX.Element {
  const { bot, t, active, onClick } = props
  return (
    <button
      type="button"
      className="wx-bots-row"
      data-active={active}
      aria-current={active}
      onClick={onClick}
      title={bot.purpose.length > 0 ? `${bot.name} · ${bot.purpose}` : bot.name}
    >
      <IconTile
        glyph={avatarGlyph(bot)}
        name={bot.name}
        size={34}
        tint={avatarTint(bot.avatar?.color)}
      />
      <span className="wx-bots-row-text">
        <span className="wx-bots-row-name">{bot.name}</span>
        <span className="wx-bots-row-purpose">{bot.purpose.length > 0 ? bot.purpose : bot.folder}</span>
      </span>
      {bot.paused ? (
        <span className="wx-bots-tag-warn"><Tag>{t('paused')}</Tag></span>
      ) : bot.firstRun ? (
        <Tag beta>{t('firstRun')}</Tag>
      ) : null}
    </button>
  )
}

function SearchResults(props: {
  results: BotSearchResult
  t: BotsSectionInjected['t']
  onSelectBot: (botId: string) => void
  onOpenChat: (sessionId: string) => void
}): React.JSX.Element {
  const tUi = useT(BOTS_NS);
  const { results, t, onSelectBot, onOpenChat } = props
  const empty = results.bots.length + results.items.length + results.chats.length === 0
  if (empty) return <div className="wx-bots-empty">{t('noResults')}</div>
  return (
    <>
      {results.bots.length > 0 ? (
        <div className="wx-bots-group">
          <div className="wx-bots-group-head">
            <span className="wx-bots-group-name">{t('searchBots')}</span>
            <span className="wx-bots-group-count">{results.bots.length}</span>
          </div>
          {results.bots.map((bot) => (
            <button
              key={bot.id}
              type="button"
              className="wx-bots-row"
              onClick={() => onSelectBot(bot.id)}
            >
              <IconTile glyph={Array.from(bot.name.trim())[0]?.toUpperCase() ?? 'B'} name={bot.name} size={28} />
              <span className="wx-bots-row-text">
                <span className="wx-bots-row-name">{bot.name}</span>
                <span className="wx-bots-row-purpose">{bot.purpose || bot.folder}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {results.items.length > 0 ? (
        <div className="wx-bots-group">
          <div className="wx-bots-group-head">
            <span className="wx-bots-group-name">{t('searchItems')}</span>
            <span className="wx-bots-group-count">{results.items.length}</span>
          </div>
          {results.items.map((item) => (
            <button
              key={item.uid}
              type="button"
              className="wx-bots-row"
              onClick={() => onSelectBot(item.botId)}
            >
              <span className="wx-bots-row-text">
                <span className="wx-bots-row-name">#{item.number} {item.title}</span>
                <span className="wx-bots-row-purpose">{ITEM_STATUS_LABEL[item.status] ? tUi(ITEM_STATUS_LABEL[item.status]) : item.status}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
      {results.chats.length > 0 ? (
        <div className="wx-bots-group">
          <div className="wx-bots-group-head">
            <span className="wx-bots-group-name">{t('searchChats')}</span>
            <span className="wx-bots-group-count">{results.chats.length}</span>
          </div>
          {results.chats.map((chat) => (
            <button
              key={chat.sessionId}
              type="button"
              className="wx-bots-row"
              onClick={() => onOpenChat(chat.sessionId)}
            >
              <span className="wx-bots-row-text">
                <span className="wx-bots-row-name">{chat.title}</span>
                <span className="wx-bots-row-purpose">{chat.botId}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  )
}

interface TabProps {
  bot: BotRecord
  t: BotsSectionInjected['t']
  host: BotsSectionInjected['host']
}

function GeneralTab(props: TabProps & {
  folders: BotFolder[]
  onSaved: (bot: BotRecord) => void | Promise<void>
}): React.JSX.Element {
  const { bot, t, host, folders, onSaved } = props
  const [name, setName] = React.useState(bot.name)
  const [purpose, setPurpose] = React.useState(bot.purpose)
  const [kind, setKind] = React.useState<'initials' | 'emoji'>(bot.avatar?.kind === 'emoji' ? 'emoji' : 'initials')
  const [text, setText] = React.useState(bot.avatar?.text ?? '')
  const [color, setColor] = React.useState(bot.avatar?.color ?? 'sky')
  const [permissionMode, setPermissionMode] = React.useState<BotPermissionMode>(bot.permissionMode)
  const [paused, setPaused] = React.useState(bot.paused)
  const [notify, setNotify] = React.useState(() => localStorage.getItem(`wexora.bot.notify.${bot.id}`) !== '0')
  const [saving, setSaving] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  // 暂停状态可能在 hero 按钮 / 侧栏被改：本地开关要跟着后端走，
  // 否则保存通用设置时会把旧的 paused 写回去。
  React.useEffect(() => {
    setPaused(bot.paused)
  }, [bot.paused])

  const preview: BotRecord['avatar'] =
    kind === 'emoji'
      ? { kind: 'emoji', text: text || '🤖', color }
      : { kind: 'initials', text: (Array.from(name.trim())[0] ?? 'B').toUpperCase(), color }

  const save = async (): Promise<void> => {
    setSaving(true)
    setSaved(false)
    try {
      const next = await host.update(bot.id, {
        name: name.trim(),
        purpose: purpose.trim(),
        avatar: preview,
        permissionMode,
        paused,
      })
      onSaved(next)
      setSaved(true)
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="wx-bots-panel">
      <section className="wx-bots-card">
        <div className="wx-bots-card-head">
          <h4 className="wx-bots-card-title">{t('identity')}</h4>
          <p className="wx-bots-card-hint">{t('identityHint')}</p>
        </div>
        <div className="wx-bots-card-body">
          <label className="wx-bots-field">
            <span>{t('botName')}</span>
            <input
              className="wx-bots-input"
              value={name}
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="wx-bots-field">
            <span>{t('purpose')}</span>
            <input
              className="wx-bots-input"
              value={purpose}
              maxLength={200}
              onChange={(event) => setPurpose(event.target.value)}
            />
          </label>
          <div className="wx-bots-field">
            <span>{t('avatar')}</span>
            <div className="wx-bots-avatar-row">
              <IconTile
                glyph={kind === 'emoji' ? (text || '🤖') : preview.text ?? 'B'}
                name={name || 'bot'}
                size={40}
                tint={avatarTint(color)}
              />
              <div className="wx-bots-segmented">
                <button
                  type="button"
                  data-active={kind === 'initials'}
                  onClick={() => setKind('initials')}
                >
                  {t('initials')}
                </button>
                <button
                  type="button"
                  data-active={kind === 'emoji'}
                  onClick={() => setKind('emoji')}
                >
                  {t('emoji')}
                </button>
              </div>
              {kind === 'emoji' ? (
                <input
                  className="wx-bots-input wx-bots-emoji-input"
                  value={text}
                  maxLength={4}
                  aria-label={t('emoji')}
                  onChange={(event) => setText(Array.from(event.target.value).slice(0, 2).join(''))}
                />
              ) : null}
              <div className="wx-bots-swatches" role="group" aria-label={t('color')}>
                {AVATAR_COLORS.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className="wx-bots-swatch"
                    data-active={color === item}
                    style={{ background: avatarTint(item) }}
                    aria-label={item}
                    title={item}
                    onClick={() => setColor(item)}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="wx-bots-card">
        <div className="wx-bots-card-head">
          <h4 className="wx-bots-card-title">{t('runtime')}</h4>
          <p className="wx-bots-card-hint">{t('runtimeHint')}</p>
        </div>
        <div className="wx-bots-card-body">
          <div className="wx-bots-grid-2">
            <label className="wx-bots-field">
              <span>{t('permission')}</span>
              <select
                className="wx-bots-select"
                value={permissionMode}
                onChange={(event) => setPermissionMode(event.target.value as BotPermissionMode)}
              >
                <option value="default">{t('permissionDefault')}</option>
                <option value="read-only">{t('permissionReadOnly')}</option>
                <option value="workspace-write">{t('permissionWorkspaceWrite')}</option>
                <option value="danger-full-access">{t('permissionDanger')}</option>
              </select>
            </label>
            <label className="wx-bots-field">
              <span>{t('folders')}</span>
              <select
                className="wx-bots-select"
                value={bot.folderId ?? ''}
                onChange={(event) =>
                  void host
                    .moveBotToFolder(bot.id, event.target.value.length > 0 ? event.target.value : undefined)
                    .then(onSaved)
                    .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
                }
              >
                <option value="">{t('ungrouped')}</option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>{folder.name}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="wx-bots-switch-row">
            <Switch checked={paused} onChange={setPaused} label={t('paused')} />
            <span>{t('paused')}</span>
          </label>
          <label className="wx-bots-switch-row">
            <Switch
              checked={notify}
              onChange={(next) => {
                setNotify(next)
                localStorage.setItem(`wexora.bot.notify.${bot.id}`, next ? '1' : '0')
              }}
              label={t('notifications')}
            />
            <span>
              {t('notifications')}
              <em className="wx-bots-inline-hint">{t('notificationsHint')}</em>
            </span>
          </label>
        </div>
      </section>

      <section className="wx-bots-card">
        <div className="wx-bots-card-head">
          <h4 className="wx-bots-card-title">{t('details')}</h4>
        </div>
        <div className="wx-bots-card-body">
          <dl className="wx-bots-meta">
            <div><dt>{t('botId')}</dt><dd><code>{bot.id}</code></dd></div>
            <div><dt>{t('homeFolder')}</dt><dd><code>bots/{bot.folder}</code></dd></div>
            <div><dt>{t('createdAt')}</dt><dd>{formatDateTime(bot.createdAt)}</dd></div>
            <div><dt>{t('updatedAt')}</dt><dd>{formatDateTime(bot.updatedAt)}</dd></div>
          </dl>
        </div>
      </section>

      {error !== null ? <p className="wx-bots-error">{error}</p> : null}
      <div className="wx-bots-save">
        <Button primary onClick={() => void save()} disabled={saving || name.trim().length === 0}>
          {saving ? t('saving') : t('save')}
        </Button>
        {saved ? <span className="wx-bots-notice">{t('saved')}</span> : null}
      </div>
    </div>
  )
}

function MemoryTab({ bot, t, host }: TabProps): React.JSX.Element {
  const [soul, setSoul] = React.useState('')
  const [memory, setMemory] = React.useState('')
  const [topics, setTopics] = React.useState<string[]>([])
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState<'soul' | 'memory' | null>(null)
  const [saved, setSaved] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [diff, setDiff] = React.useState('')
  const [versions, setVersions] = React.useState<Array<{ id: string; createdAt: number }>>([])

  React.useEffect(() => {
    let alive = true
    void Promise.all([host.readSoul(bot.id), host.readMemory(bot.id)])
      .then(([soulText, memoryView]) => {
        if (!alive) return
        setSoul(soulText)
        setMemory(memoryView.text)
        setTopics(memoryView.topics)
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [bot.id, host])

  const saveSoul = async (): Promise<void> => {
    setSaving('soul')
    try {
      await host.updateSoul(bot.id, soul)
      setSaved('soul')
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(null)
    }
  }

  const saveMemory = async (): Promise<void> => {
    setSaving('memory')
    try {
      await host.updateMemory(bot.id, memory)
      setSaved('memory')
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(null)
    }
  }

  const loadHistory = React.useCallback(async () => {
    try {
      setVersions(await host.memoryHistory(bot.id))
    } catch {
      /* 历史不可用不阻断编辑 */
    }
  }, [bot.id, host])

  React.useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  const upkeep = async (): Promise<void> => {
    setSaving('memory')
    try {
      const result = await host.upkeepMemory(bot.id, memory)
      setDiff(result.diff)
      setSaved('memory')
      setError(null)
      await loadHistory()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(null)
    }
  }

  const undo = async (): Promise<void> => {
    setSaving('memory')
    try {
      const result = await host.undoMemory(bot.id)
      if (result.ok && result.restored !== undefined) {
        setMemory(result.restored)
        setSaved('memory')
      }
      setError(null)
      await loadHistory()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(null)
    }
  }

  return (
    <div className="wx-bots-panel">
      {loading ? <div className="wx-bots-empty">…</div> : null}

      <section className="wx-bots-card">
        <div className="wx-bots-card-head">
          <h4 className="wx-bots-card-title">{t('soul')}</h4>
          <p className="wx-bots-card-hint">{t('soulHint')}</p>
        </div>
        <div className="wx-bots-card-body">
          <textarea
            className="wx-bots-textarea wx-bots-code"
            value={soul}
            rows={12}
            onChange={(event) => {
              setSoul(event.target.value)
              setSaved(null)
            }}
          />
        </div>
        <div className="wx-bots-card-foot">
          <Button primary onClick={() => void saveSoul()} disabled={saving !== null}>
            {saving === 'soul' ? t('saving') : t('save')}
          </Button>
          {saved === 'soul' ? <span className="wx-bots-notice">{t('saved')}</span> : null}
        </div>
      </section>

      <section className="wx-bots-card">
        <div className="wx-bots-card-head">
          <h4 className="wx-bots-card-title">{t('memoryMd')}</h4>
          <p className="wx-bots-card-hint">{t('memoryHint')}</p>
        </div>
        <div className="wx-bots-card-body">
          <textarea
            className="wx-bots-textarea wx-bots-code"
            value={memory}
            rows={10}
            onChange={(event) => {
              setMemory(event.target.value)
              setSaved(null)
            }}
          />
          {diff.length > 0 ? <pre className="wx-bots-diff">{diff}</pre> : null}
        </div>
        <div className="wx-bots-card-foot">
          <Button primary onClick={() => void saveMemory()} disabled={saving !== null}>
            {saving === 'memory' ? t('saving') : t('save')}
          </Button>
          <Button onClick={() => void upkeep()} disabled={saving !== null}>{t('memoryUpkeep')}</Button>
          <Button onClick={() => void undo()} disabled={saving !== null || versions.length === 0}>
            {t('undo')}
          </Button>
          {saved === 'memory' ? <span className="wx-bots-notice">{t('saved')}</span> : null}
        </div>
      </section>

      {versions.length > 0 ? (
        <section className="wx-bots-card">
          <div className="wx-bots-card-head">
            <h4 className="wx-bots-card-title">{t('history')}</h4>
            <p className="wx-bots-card-hint">{versions.length}</p>
          </div>
          <ul className="wx-bots-list-plain">
            {versions.slice(-5).reverse().map((version) => (
              <li key={version.id}>{formatDateTime(version.createdAt)}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {topics.length > 0 ? (
        <section className="wx-bots-card">
          <div className="wx-bots-card-head">
            <h4 className="wx-bots-card-title">{t('topics')}</h4>
          </div>
          <ul className="wx-bots-list-plain">
            {topics.map((topic) => <li key={topic}><code>{topic}</code></li>)}
          </ul>
        </section>
      ) : null}

      {error !== null ? <p className="wx-bots-error">{error}</p> : null}
    </div>
  )
}
