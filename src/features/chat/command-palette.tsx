/**
 * 命令面板（P3-2 / P3-3 / P3-6 / P3-14）。
 *
 *   Ctrl/Cmd+K  命令面板：导航 / 会话 / 应用
 *   Ctrl/Cmd+P  文件跳转（工作区文件模糊搜索）
 *
 * 会话搜索、导出、分享走后端 RPC（`session.search` / `session.export` /
 * `session.share`），RPC 出口由 `chrome.ts` 装配时注入 `rpc-bridge`。
 * 切换会话走框架的 `sessions.open`（同样由桥注入）。
 */
import React from 'react'
import { callRpc, getOpenSessionBridge, openSessionById, resyncSession } from './rpc-bridge'
import { openPage, type PageId } from '@/features/pages/store'
import { openCustomCommandsModal } from './custom-commands-modal-store'
import { getCurrentSession, openPreviewTab } from '@/features/preview/right-panel-store'
import { useT } from '@/features/i18n-bridge'
import { WEXORA_CHAT_NS, type ChatLocaleKey } from './locales'
import { AGENT_NS } from '@/features/agent/locales'
import { AGENT_TAB_CATALOG } from '@/features/agent/tab-catalog'

type GroupKey = 'nav' | 'session' | 'app'

interface Command {
  id: string
  label: string
  hint: string
  group: GroupKey
  run(): void | Promise<void>
}

interface SessionHit {
  sessionId: string
  title?: string
  snippet: string
}

interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
  depth: number
}

function shellCommand(command: 'settings' | 'reload' | 'restart' | 'check-update'): void {
  const bridge = (window as unknown as { wexora?: { command?: (name: string) => Promise<void> } }).wexora
  if (bridge?.command !== undefined) void bridge.command(command)
}

/** 当前会话 id（右栏 store 由框架的会话切换驱动）。 */
function currentSessionId(): string | undefined {
  return getCurrentSession()
}

const PAGES: Array<{ id: PageId; nameKey: ChatLocaleKey; hintKey: ChatLocaleKey }> = [
  { id: 'agent', nameKey: 'pageAgent', hintKey: 'pageAgentHint' },
  { id: 'bots', nameKey: 'pageBots', hintKey: 'pageBotsHint' },
  { id: 'mcp-skills', nameKey: 'pageMcp', hintKey: 'pageMcpHint' },
]

export function CommandPalette(): React.ReactNode {
  const t = useT(WEXORA_CHAT_NS)
  const tAgent = useT(AGENT_NS)
  const [open, setOpen] = React.useState(false)
  const [mode, setMode] = React.useState<'command' | 'file'>('command')
  const [query, setQuery] = React.useState('')
  const [activeIndex, setActiveIndex] = React.useState(0)
  const [sessions, setSessions] = React.useState<SessionHit[]>([])
  const [files, setFiles] = React.useState<FileEntry[]>([])
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)

  const run = React.useCallback(async (action: () => void | Promise<void>): Promise<void> => {
    setBusy(true)
    setNotice('')
    try {
      await action()
      setOpen(false)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }, [])

  const commands = React.useMemo<Command[]>(
    () => [
      ...PAGES.map<Command>((page) => ({
        id: `page-${page.id}`,
        label: t('openPage', { name: t(page.nameKey) }),
        hint: t(page.hintKey),
        group: 'nav',
        run: () => openPage(page.id),
      })),
      // U-11：智能体页全部标签直达（如输入「权限」过滤出「工具权限」）。
      ...AGENT_TAB_CATALOG.map<Command>((tab) => ({
        id: `agent-tab-${tab.id}`,
        label: tAgent(tab.key),
        hint: `${t('pageAgent')} · ${t('openPage', { name: tAgent(tab.key) })}`,
        group: 'nav',
        run: () => openPage('agent', { tab: tab.id }),
      })),
      {
        id: 'custom-slash-commands',
        label: t('openCustomCommandsCmd'),
        hint: t('openCustomCommandsHint'),
        group: 'nav',
        run: () => openCustomCommandsModal(),
      },
      {
        id: 'session-export',
        label: t('cmdExport'),
        hint: t('cmdExportHint'),
        group: 'session',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error(t('noSession'))
          const result = (await callRpc('session.export', { sessionId, format: 'markdown' })) as { text?: string } | undefined
          const text = result?.text ?? ''
          const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const anchor = document.createElement('a')
          anchor.href = url
          anchor.download = `wexora-session-${sessionId}.md`
          anchor.click()
          URL.revokeObjectURL(url)
        },
      },
      {
        id: 'session-share',
        label: t('cmdShare'),
        hint: t('cmdShareHint'),
        group: 'session',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error(t('noSession'))
          const result = (await callRpc('session.share', { sessionId })) as { token?: string; url?: string } | undefined
          const rawUrl = result?.url ?? ''
          const link = rawUrl.startsWith('/')
            ? window.location.origin.startsWith('http')
              ? new URL(rawUrl, window.location.origin).href
              : rawUrl
            : rawUrl.length > 0
              ? rawUrl
              : result?.token === undefined
                ? ''
                : `wexora://share/${result.token}`
          if (link.length === 0) throw new Error(t('shareLinkFailed'))
          await navigator.clipboard.writeText(link)
        },
      },
      {
        id: 'session-fork-turn',
        label: t('cmdForkTurn'),
        hint: t('cmdForkTurnHint'),
        group: 'session',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error(t('noSession'))
          // U-7：从本轮末尾分叉——取最近一条 turn/end 的事件 seq，找不到则用最新事件 seq。
          const history = (await callRpc('session.history', { sessionId, limit: 500 })) as
            | { events?: Array<{ event?: { seq?: number; type?: string } }> }
            | undefined
          const events = (history?.events ?? []).map((item) => item.event)
          const turnEnds = events.filter((event) => event?.type === 'turn/end' && typeof event.seq === 'number')
          const seq = turnEnds.length > 0 ? turnEnds[turnEnds.length - 1]!.seq! : events.at(-1)?.seq
          if (seq === undefined) throw new Error(t('forkFailed'))
          const forked = (await callRpc('session.forkAt', { sessionId, seq })) as { sessionId?: string } | undefined
          if (forked?.sessionId === undefined) throw new Error(t('forkFailed'))
          const open = getOpenSessionBridge()
          if (open !== undefined) open(forked.sessionId)
          else openSessionById(forked.sessionId)
        },
      },
      {
        id: 'session-checkpoint',
        label: t('cmdCheckpoint'),
        hint: t('cmdCheckpointHint'),
        group: 'session',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error(t('noSession'))
          const result = (await callRpc('session.checkpoint', { sessionId })) as { id?: string } | undefined
          if (result?.id === undefined) throw new Error(t('checkpointFailed'))
        },
      },
      {
        id: 'session-rollback-latest',
        label: t('cmdRollback'),
        hint: t('cmdRollbackHint'),
        group: 'session',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error(t('noSession'))
          const listed = (await callRpc('session.checkpoints', { sessionId })) as
            | { checkpoints?: Array<{ id: string }> }
            | undefined
          const checkpoints = listed?.checkpoints ?? []
          const latest = checkpoints[checkpoints.length - 1]
          if (latest === undefined) throw new Error(t('noCheckpoint'))
          await callRpc('session.rollback', { sessionId, checkpointId: latest.id })
          await resyncSession(sessionId)
        },
      },
      {
        id: 'logs',
        label: t('cmdLogs'),
        hint: t('cmdLogsHint'),
        group: 'app',
        run: () => {
          window.dispatchEvent(new CustomEvent('wexora:open-logs'))
        },
      },
      {
        id: 'new-window',
        label: t('cmdNewWindow'),
        hint: t('cmdNewWindowHint'),
        group: 'app',
        run: async () => {
          const bridge = (window as unknown as { wexora?: { openWindow?: (id?: string) => Promise<{ ok: boolean }> } }).wexora
          if (bridge?.openWindow === undefined) throw new Error(t('multiWindowUnsupported'))
          await bridge.openWindow(currentSessionId())
        },
      },
      {
        id: 'focus-input',
        label: t('cmdFocusInput'),
        hint: t('cmdFocusInputHint'),
        group: 'app',
        run: () => {
          const textarea = document.querySelector<HTMLTextAreaElement>('textarea')
          textarea?.focus()
        },
      },
      { id: 'settings', label: t('cmdSettings'), hint: t('cmdSettingsHint'), group: 'app', run: () => shellCommand('settings') },
      { id: 'reload', label: t('cmdReload'), hint: t('cmdReloadHint'), group: 'app', run: () => shellCommand('reload') },
      { id: 'restart', label: t('cmdRestart'), hint: t('cmdRestartHint'), group: 'app', run: () => shellCommand('restart') },
      { id: 'check-update', label: t('cmdCheckUpdate'), hint: t('cmdCheckUpdateHint'), group: 'app', run: () => shellCommand('check-update') },
    ],
    [t, tAgent],
  )

  // 会话搜索：输入 >= 1 个字符后异步查（防抖 200ms）。
  React.useEffect(() => {
    if (!open || mode !== 'command' || query.trim().length === 0) {
      setSessions([])
      return undefined
    }
    const timer = setTimeout(() => {
      void callRpc('session.search', { query: query.trim() })
        .then((result) => {
          const items = (result as { items?: SessionHit[] } | undefined)?.items
          setSessions(Array.isArray(items) ? items : [])
        })
        .catch(() => setSessions([]))
    }, 200)
    return () => clearTimeout(timer)
  }, [open, mode, query])

  // 文件跳转：输入 >= 1 个字符后拉工作区文件树（一次性，前端过滤）。
  React.useEffect(() => {
    if (!open || mode !== 'file') return undefined
    let alive = true
    // 后端 workspaceFileTree 要求非空 path（否则报 path is required）；传 '.' 解析到会话 cwd。
    void callRpc('workspaceFiles.tree', { sessionId: currentSessionId(), path: '.' })
      .then((result) => {
        if (!alive) return
        const entries = (result as { entries?: FileEntry[] } | undefined)?.entries
        setFiles(Array.isArray(entries) ? entries.filter((entry) => !entry.isDirectory) : [])
      })
      .catch(() => {
        if (alive) setFiles([])
      })
    return () => {
      alive = false
    }
  }, [open, mode])

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const mod = event.ctrlKey || event.metaKey
      if (mod && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setMode('command')
        setOpen((current) => !current)
        setQuery('')
        return
      }
      if (mod && event.key.toLowerCase() === 'p') {
        event.preventDefault()
        setMode('file')
        setOpen(true)
        setQuery('')
        return
      }
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  React.useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  // U-11：查询、模式或开关变化时回到首项。
  React.useEffect(() => {
    setActiveIndex(0)
  }, [query, mode, open])

  const needle = query.trim().toLowerCase()
  const filteredCommands = commands.filter((command) => {
    if (needle.length === 0) return true
    return command.label.toLowerCase().includes(needle) || command.hint.toLowerCase().includes(needle)
  })
  const filteredFiles = needle.length === 0
    ? files.slice(0, 20)
    : files
        .filter((file) => file.name.toLowerCase().includes(needle) || file.path.toLowerCase().includes(needle))
        .slice(0, 20)

  const groups: Array<{ key: GroupKey; label: string }> = [
    { key: 'nav', label: t('groupNav') },
    { key: 'session', label: t('groupSession') },
    { key: 'app', label: t('groupApp') },
  ]
  const orderedCommands = groups.flatMap((group) =>
    filteredCommands.filter((command) => command.group === group.key),
  )
  const itemCount = mode === 'file' ? filteredFiles.length : orderedCommands.length
  const clampedActive = itemCount === 0 ? -1 : Math.min(Math.max(activeIndex, 0), itemCount - 1)

  if (!open) return null

  return (
    <div
      role="dialog"
      aria-label={mode === 'file' ? t('ariaFileJump') : t('ariaCommandPalette')}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(0,0,0,0.35)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '12vh',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setOpen(false)
      }}
    >
      <div
        style={{
          width: 'min(640px, 92vw)',
          maxHeight: '70vh',
          overflow: 'auto',
          background: 'var(--wx-bg-elevated, var(--wx-bg-base))',
          color: 'var(--wx-label-primary)',
          border: '1px solid var(--wx-border, rgba(127,127,127,0.25))',
          borderRadius: 12,
          boxShadow: '0 12px 40px rgba(0,0,0,0.28)',
          padding: 8,
        }}
      >
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded={open}
          aria-controls="wexora-cmd-listbox"
          aria-activedescendant={clampedActive >= 0 ? `wexora-cmd-opt-${clampedActive}` : undefined}
          aria-autocomplete="list"
          value={query}
          placeholder={mode === 'file' ? t('placeholderFile') : t('placeholderCommand')}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              if (itemCount === 0) return
              const delta = event.key === 'ArrowDown' ? 1 : -1
              const next = clampedActive < 0 ? 0 : (clampedActive + delta + itemCount) % itemCount
              setActiveIndex(next)
              return
            }
            if (event.key !== 'Enter') return
            event.preventDefault()
            if (mode === 'file') {
              const file = clampedActive >= 0 ? filteredFiles[clampedActive] : undefined
              if (file === undefined) return
              void run(async () => {
                openPreviewTab(file.path, currentSessionId(), file.name)
              })
              return
            }
            const command = clampedActive >= 0 ? orderedCommands[clampedActive] : undefined
            if (command === undefined) return
            void run(command.run)
          }}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '10px 12px',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'inherit',
            font: '14px/22px var(--wx-font-sans, system-ui)',
          }}
        />

        {notice.length > 0 && (
          <div style={{ padding: '6px 12px', color: 'var(--wx-error-secondary)', fontSize: 12 }}>{notice}</div>
        )}
        {busy && <div style={{ padding: '6px 12px', color: 'var(--wx-label-secondary)', fontSize: 12 }}>{t('busy')}</div>}

        <div id="wexora-cmd-listbox" role="listbox">
        {mode === 'file' ? (
          filteredFiles.length === 0 ? (
            <div style={{ padding: '12px', color: 'var(--wx-label-secondary)', fontSize: 13 }}>
              {needle.length === 0 ? t('filePrompt') : t('noMatchFiles')}
            </div>
          ) : (
            filteredFiles.map((file, index) => (
              <button
                key={file.path}
                id={`wexora-cmd-opt-${index}`}
                type="button"
                role="option"
                aria-selected={index === clampedActive}
                data-active={index === clampedActive || undefined}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() =>
                  void run(async () => {
                    openPreviewTab(file.path, currentSessionId(), file.name)
                  })
                }
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  gap: 2,
                  width: '100%',
                  padding: '8px 12px',
                  border: 'none',
                  borderRadius: 8,
                  background: index === clampedActive ? 'var(--wx-interactive-bg-hover, rgba(127,127,127,0.14))' : 'transparent',
                  color: 'inherit',
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <span style={{ fontSize: 13 }}>{file.name}</span>
                <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)' }}>{file.path}</span>
              </button>
            ))
          )
        ) : (
          <>
            {groups.map((group) => {
              const rows = orderedCommands.filter((command) => command.group === group.key)
              if (rows.length === 0) return null
              return (
                <div key={group.key}>
                  <div style={{ padding: '8px 12px 4px', fontSize: 11, color: 'var(--wx-label-secondary)' }}>{group.label}</div>
                  {rows.map((command) => {
                    const index = orderedCommands.indexOf(command)
                    const selected = index === clampedActive
                    return (
                      <button
                        key={command.id}
                        id={`wexora-cmd-opt-${index}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-active={selected || undefined}
                        onMouseEnter={() => setActiveIndex(index)}
                        onClick={() => void run(command.run)}
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'flex-start',
                          gap: 2,
                          width: '100%',
                          padding: '8px 12px',
                          border: 'none',
                          borderRadius: 8,
                          background: selected ? 'var(--wx-interactive-bg-hover, rgba(127,127,127,0.14))' : 'transparent',
                          color: 'inherit',
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        <span style={{ fontSize: 13 }}>{command.label}</span>
                        <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)' }}>{command.hint}</span>
                      </button>
                    )
                  })}
                </div>
              )
            })}

            {sessions.length > 0 && (
              <div>
                <div style={{ padding: '8px 12px 4px', fontSize: 11, color: 'var(--wx-label-secondary)' }}>{t('groupSession')}</div>
                {sessions.map((hit) => (
                  <button
                    key={hit.sessionId}
                    type="button"
                    onClick={() => {
                      const open = getOpenSessionBridge()
                      if (open === undefined) {
                        setNotice(t('bridgeNotReady'))
                        return
                      }
                      open(hit.sessionId)
                      setOpen(false)
                    }}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: 2,
                      width: '100%',
                      padding: '8px 12px',
                      border: 'none',
                      borderRadius: 8,
                      background: 'transparent',
                      color: 'inherit',
                      textAlign: 'left',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ fontSize: 13 }}>{hit.title ?? hit.sessionId}</span>
                    <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)' }}>{hit.snippet}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        </div>
      </div>
    </div>
  )
}