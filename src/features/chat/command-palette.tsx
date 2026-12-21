/**
 * 命令面板（P8-09）：Ctrl/Cmd+K 打开，输入过滤，Enter 执行。
 *
 * 命令走壳的 `wexora:command`（设置 / 刷新 / 重启 / 关于）与本地聚焦输入框。
 */
import React from 'react'

interface Command {
  id: string
  label: string
  hint: string
  run(): void
}

function shellCommand(command: 'settings' | 'reload' | 'restart' | 'about'): void {
  const bridge = (window as unknown as { wexora?: { command?: (name: string) => Promise<void> } }).wexora
  if (bridge?.command !== undefined) void bridge.command(command)
}

export function CommandPalette(): React.ReactNode {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')
  const inputRef = React.useRef<HTMLInputElement>(null)

  const commands = React.useMemo<Command[]>(
    () => [
      {
        id: 'focus-input',
        label: '聚焦输入框',
        hint: '把光标放到对话输入框',
        run: () => {
          const textarea = document.querySelector<HTMLTextAreaElement>('textarea')
          textarea?.focus()
        },
      },
      { id: 'settings', label: '打开设置', hint: '模型 / Agent 预设 / 通用设置', run: () => shellCommand('settings') },
      { id: 'reload', label: '刷新界面', hint: '重新加载前端', run: () => shellCommand('reload') },
      { id: 'restart', label: '重新启动', hint: '重启 Wexora', run: () => shellCommand('restart') },
      { id: 'about', label: '关于 Wexora', hint: '版本信息', run: () => shellCommand('about') },
    ],
    [],
  )

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setOpen((current) => !current)
        setQuery('')
      } else if (event.key === 'Escape') {
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  React.useEffect(() => {
    if (open) inputRef.current?.focus()
  }, [open])

  if (!open) return null
  const filtered = commands.filter((command) => {
    const needle = query.trim().toLowerCase()
    return needle.length === 0 || command.label.toLowerCase().includes(needle) || command.hint.toLowerCase().includes(needle)
  })

  return (
    <div
      role="dialog"
      aria-label="命令面板"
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
          width: 520,
          maxHeight: 420,
          overflow: 'auto',
          background: 'var(--wx-bg-layer-1)',
          border: '1px solid var(--wx-border-l2)',
          borderRadius: 12,
          boxShadow: '0 12px 40px rgba(0,0,0,0.25)',
          padding: 10,
        }}
      >
        <input
          ref={inputRef}
          value={query}
          placeholder="输入命令…"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && filtered[0] !== undefined) {
              filtered[0].run()
              setOpen(false)
            }
          }}
          style={{
            width: '100%',
            height: 38,
            padding: '0 12px',
            border: '1px solid var(--wx-border-l2)',
            borderRadius: 8,
            background: 'var(--wx-bg-layer-2)',
            color: 'var(--wx-label-primary)',
            fontSize: 13,
          }}
        />
        <div style={{ marginTop: 8 }}>
          {filtered.length === 0 ? (
            <div style={{ padding: '12px', color: 'var(--wx-label-tertiary)', fontSize: 12 }}>没有匹配的命令</div>
          ) : (
            filtered.map((command) => (
              <button
                key={command.id}
                type="button"
                onClick={() => {
                  command.run()
                  setOpen(false)
                }}
                style={{
                  display: 'flex',
                  width: '100%',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '9px 12px',
                  border: 'none',
                  borderRadius: 8,
                  background: 'transparent',
                  color: 'var(--wx-label-primary)',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span style={{ fontSize: 13 }}>{command.label}</span>
                <span style={{ fontSize: 11, color: 'var(--wx-label-tertiary)' }}>{command.hint}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
