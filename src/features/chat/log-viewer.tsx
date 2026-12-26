/**
 * 日志面板（P3-12）。
 *
 * 读主进程 `<userData>/logs/main.log` 的尾部，支持按关键词过滤与导出。
 * 之前用户遇到问题只能靠猜；现在至少能看到主进程侧的报错。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'

interface LogsResult {
  ok: boolean
  path: string
  lines: string[]
  total: number
  error?: string
}

export function LogViewer(props: { onClose: () => void }): React.ReactNode {
  const tUi = useT(WEXORA_CHAT_NS);
  const { onClose } = props
  const [state, setState] = React.useState<{ phase: 'loading' } | { phase: 'done'; data: LogsResult } | { phase: 'error'; message: string }>({ phase: 'loading' })
  const [filter, setFilter] = React.useState('')

  const load = React.useCallback(async (): Promise<void> => {
    setState({ phase: 'loading' })
    const bridge = (window as unknown as { wexora?: { logs?: (limit?: number) => Promise<LogsResult> } }).wexora
    if (bridge?.logs === undefined) {
      setState({ phase: 'error', message: translate(WEXORA_CHAT_NS, 'readingLogsIsNotSupported') })
      return
    }
    try {
      setState({ phase: 'done', data: await bridge.logs(400) })
    } catch (error) {
      setState({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  const lines = state.phase === 'done' ? state.data.lines : []
  const needle = filter.trim().toLowerCase()
  const visible = needle.length === 0 ? lines : lines.filter((line) => line.toLowerCase().includes(needle))

  const exportLogs = (): void => {
    if (state.phase !== 'done') return
    const blob = new Blob([state.data.lines.join('\n')], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'wexora-main.log'
    anchor.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div
      role="dialog"
      aria-label={tUi('logs')}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10001,
        background: 'rgba(0,0,0,0.4)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        style={{
          width: 'min(880px, 94vw)',
          maxHeight: '80vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--wx-bg-elevated, var(--wx-bg-base))',
          color: 'var(--wx-label-primary)',
          border: '1px solid var(--wx-border, rgba(127,127,127,0.25))',
          borderRadius: 12,
          boxShadow: '0 12px 40px rgba(0,0,0,0.3)',
          overflow: 'hidden',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid var(--wx-border, rgba(127,127,127,0.2))' }}>
          <strong style={{ fontSize: 14 }}>{tUi('mainProcessLogs')}</strong>
          <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {state.phase === 'done' ? state.data.path : ''}
          </span>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
            <button type="button" onClick={() => void load()} style={{ cursor: 'pointer' }}>{tUi('refresh')}</button>
            <button type="button" onClick={exportLogs} disabled={state.phase !== 'done'} style={{ cursor: 'pointer' }}>{tUi('export')}</button>
            <button type="button" onClick={onClose} style={{ cursor: 'pointer' }}>{tUi('close')}</button>
          </div>
        </div>
        <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--wx-border, rgba(127,127,127,0.2))' }}>
          <input
            value={filter}
            placeholder={tUi('filterKeywordsEGError')}
            onChange={(event) => setFilter(event.target.value)}
            style={{ width: '100%', boxSizing: 'border-box' }}
          />
        </div>
        <pre
          style={{
            margin: 0,
            padding: '10px 14px',
            overflow: 'auto',
            flex: 1,
            fontFamily: 'var(--wx-code-font, ui-monospace, Consolas, monospace)',
            fontSize: 12,
            lineHeight: 1.55,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
          }}
        >
          {state.phase === 'loading' && '加载中…'}
          {state.phase === 'error' && state.message}
          {state.phase === 'done' && (state.data.ok ? visible.join('\n') : `读取失败：${state.data.error ?? '未知错误'}`)}
        </pre>
      </div>
    </div>
  )
}