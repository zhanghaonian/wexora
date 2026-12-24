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
import { callRpc, getOpenSessionBridge } from './rpc-bridge'
import { openPage, type PageId } from '@/features/pages/store'
import { getCurrentSession, openPreviewTab } from '@/features/preview/right-panel-store'

interface Command {
  id: string
  label: string
  hint: string
  group: '导航' | '会话' | '应用'
  run(): void | Promise<void>
}

interface SessionHit {
  sessionId: string
  snippet: string
}

interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
  depth: number
}

function shellCommand(command: 'settings' | 'reload' | 'restart' | 'about'): void {
  const bridge = (window as unknown as { wexora?: { command?: (name: string) => Promise<void> } }).wexora
  if (bridge?.command !== undefined) void bridge.command(command)
}

/** 当前会话 id（右栏 store 由框架的会话切换驱动）。 */
function currentSessionId(): string | undefined {
  return getCurrentSession()
}

const PAGES: Array<{ id: PageId; label: string; hint: string }> = [
  { id: 'agent', label: '智能体', hint: '计划 / 任务 / 目标 / 工作流 / 权限 / 审计' },
  { id: 'bots', label: '机器人', hint: 'bot 身份 / 记忆 / 自动化 / 连接器' },
  { id: 'mcp-skills', label: 'MCP 与技能', hint: 'MCP 服务器 / 技能市场 / 本地技能' },
]

export function CommandPalette(): React.ReactNode {
  const [open, setOpen] = React.useState(false)
  const [mode, setMode] = React.useState<'command' | 'file'>('command')
  const [query, setQuery] = React.useState('')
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
        label: `打开${page.label}`,
        hint: page.hint,
        group: '导航',
        run: () => openPage(page.id),
      })),
      {
        id: 'session-export',
        label: '导出当前会话（Markdown）',
        hint: '把当前会话导出为 Markdown 文件',
        group: '会话',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error('没有打开的会话')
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
        label: '复制会话分享链接',
        hint: '生成只读分享 token 并复制到剪贴板',
        group: '会话',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error('没有打开的会话')
          const result = (await callRpc('session.share', { sessionId })) as { token?: string; url?: string } | undefined
          const link = result?.url ?? (result?.token === undefined ? '' : `wexora://share/${result.token}`)
          if (link.length === 0) throw new Error('分享链接生成失败')
          await navigator.clipboard.writeText(link)
        },
      },
      {
        id: 'session-checkpoint',
        label: '保存会话检查点',
        hint: '记录当前回合位置，之后可一键回滚（保留最近 10 个）',
        group: '会话',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error('没有打开的会话')
          const result = (await callRpc('session.checkpoint', { sessionId })) as { id?: string } | undefined
          if (result?.id === undefined) throw new Error('检查点保存失败')
        },
      },
      {
        id: 'session-rollback-latest',
        label: '回滚到最近检查点',
        hint: '截断消息并恢复检查点时的 LLM 上下文（事件流保留审计）',
        group: '会话',
        run: async () => {
          const sessionId = currentSessionId()
          if (sessionId === undefined) throw new Error('没有打开的会话')
          const listed = (await callRpc('session.checkpoints', { sessionId })) as
            | { checkpoints?: Array<{ id: string }> }
            | undefined
          const checkpoints = listed?.checkpoints ?? []
          const latest = checkpoints[checkpoints.length - 1]
          if (latest === undefined) throw new Error('没有可用的检查点')
          await callRpc('session.rollback', { sessionId, checkpointId: latest.id })
        },
      },
      {
        id: 'logs',
        label: '查看主进程日志',
        hint: '排查启动 / 后端 / 插件问题时用',
        group: '应用',
        run: () => {
          window.dispatchEvent(new CustomEvent('wexora:open-logs'))
        },
      },
      {
        id: 'new-window',
        label: '在新窗口打开当前会话',
        hint: '把当前会话放到独立窗口（可拖到第二屏）',
        group: '应用',
        run: async () => {
          const bridge = (window as unknown as { wexora?: { openWindow?: (id?: string) => Promise<{ ok: boolean }> } }).wexora
          if (bridge?.openWindow === undefined) throw new Error('当前环境不支持多窗口')
          await bridge.openWindow(currentSessionId())
        },
      },
      {
        id: 'focus-input',
        label: '聚焦输入框',
        hint: '把光标放到对话输入框',
        group: '应用',
        run: () => {
          const textarea = document.querySelector<HTMLTextAreaElement>('textarea')
          textarea?.focus()
        },
      },
      { id: 'settings', label: '打开设置', hint: '模型 / Agent 预设 / 通用设置', group: '应用', run: () => shellCommand('settings') },
      { id: 'reload', label: '刷新界面', hint: '重新加载前端', group: '应用', run: () => shellCommand('reload') },
      { id: 'restart', label: '重新启动', hint: '重启 Wexora', group: '应用', run: () => shellCommand('restart') },
      { id: 'about', label: '关于 Wexora', hint: '版本信息', group: '应用', run: () => shellCommand('about') },
    ],
    [],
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
    void callRpc('workspaceFiles.tree', {})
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

  if (!open) return null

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

  const groups = ['导航', '会话', '应用'] as const

  return (
    <div
      role="dialog"
      aria-label={mode === 'file' ? '文件跳转' : '命令面板'}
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
          value={query}
          placeholder={mode === 'file' ? '输入文件名跳转…' : '输入命令，或输入关键词搜索会话…'}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            if (mode === 'file') {
              const file = filteredFiles[0]
              if (file === undefined) return
              void run(async () => {
                openPreviewTab(file.path, currentSessionId(), file.name)
              })
              return
            }
            const command = filteredCommands[0]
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
        {busy && <div style={{ padding: '6px 12px', color: 'var(--wx-label-secondary)', fontSize: 12 }}>处理中…</div>}

        {mode === 'file' ? (
          filteredFiles.length === 0 ? (
            <div style={{ padding: '12px', color: 'var(--wx-label-secondary)', fontSize: 13 }}>
              {needle.length === 0 ? '输入文件名开始搜索' : '没有匹配的文件'}
            </div>
          ) : (
            filteredFiles.map((file) => (
              <button
                key={file.path}
                type="button"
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
                  background: 'transparent',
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
              const rows = filteredCommands.filter((command) => command.group === group)
              if (rows.length === 0) return null
              return (
                <div key={group}>
                  <div style={{ padding: '8px 12px 4px', fontSize: 11, color: 'var(--wx-label-secondary)' }}>{group}</div>
                  {rows.map((command) => (
                    <button
                      key={command.id}
                      type="button"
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
                        background: 'transparent',
                        color: 'inherit',
                        textAlign: 'left',
                        cursor: 'pointer',
                      }}
                    >
                      <span style={{ fontSize: 13 }}>{command.label}</span>
                      <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)' }}>{command.hint}</span>
                    </button>
                  ))}
                </div>
              )
            })}

            {sessions.length > 0 && (
              <div>
                <div style={{ padding: '8px 12px 4px', fontSize: 11, color: 'var(--wx-label-secondary)' }}>会话</div>
                {sessions.map((hit) => (
                  <button
                    key={hit.sessionId}
                    type="button"
                    onClick={() => {
                      const open = getOpenSessionBridge()
                      if (open === undefined) {
                        setNotice('会话桥尚未就绪')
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
                    <span style={{ fontSize: 13 }}>{hit.sessionId}</span>
                    <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)' }}>{hit.snippet}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}