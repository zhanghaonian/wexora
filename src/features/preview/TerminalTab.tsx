/**
 * 右侧面板 · 终端页（xterm.js + node-pty）。
 *
 * 后端 spawn 一个**真 pty**（Windows 上是 conpty 包起来的 cmd.exe），
 * 走 WebSocket `/api/terminal` 双向通道；前端用 xterm.js 渲染。
 *
 * 这样得到的是真正的终端体验：命令回显、ANSI 颜色、光标、`cd` 后的提示符、
 * 全屏程序（vim / less）都正常——不是「一条命令一次结果」的简化版。
 */

import { translate , useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { callPreviewRpc } from './rpc'
import { registerTerminalPrefillHandler } from './terminal-prefill'

type ShellKind = 'cmd' | 'powershell' | 'pwsh' | 'bash'

interface TerminalProps {
  sessionId?: string
}

const SHELL_LABEL: Record<ShellKind, string> = {
  cmd: 'CMD',
  powershell: 'PowerShell',
  pwsh: 'PowerShell 7',
  bash: 'Bash',
}

export function TerminalTab({ sessionId }: TerminalProps): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const [shell, setShell] = useState<ShellKind>('cmd')
  const [connected, setConnected] = useState(false)
  const [status, setStatus] = useState('正在连接…')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 后端要求先授权 run_command（会话不是「完全权限」时）。 */
  const [needsApproval, setNeedsApproval] = useState(false)
  const [approving, setApproving] = useState(false)

  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const shellRef = useRef<ShellKind>('cmd')
  const sessionIdRef = useRef<string | undefined>(sessionId)
  const fitRef = useRef<FitAddon | null>(null)
  // 首次挂载 effect 通过 ref 调最新的 connect，避免闭包过期与 exhaustive-deps 冲突。
  const connectRef = useRef<(kind: ShellKind) => void>(() => {})

  // 连接 / 重连。xterm 实例只建一次，重连只换 WS。
  const connect = (kind: ShellKind): void => {
    if (typeof WebSocket === 'undefined') {
      setError(translate(WEXORA_PREVIEW_NS, 'websocketIsNotSupportedIn'))
      return
    }
    const term = termRef.current
    if (term === null) return

    setBusy(true)
    setError('')
    setNeedsApproval(false)
    setStatus(translate(WEXORA_PREVIEW_NS, 'connecting'))
    shellRef.current = kind

    wsRef.current?.close()
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${protocol}//${location.host}/api/terminal`)
    wsRef.current = ws

    ws.onopen = (): void => {
      setConnected(true)
      setBusy(false)
      setStatus(translate(WEXORA_PREVIEW_NS, 'connected'))
      ws.send(JSON.stringify({ type: 'open', sessionId: sessionIdRef.current, shell: kind }))
    }
    ws.onmessage = (event: MessageEvent<string>): void => {
      let message: {
        type?: string
        shell?: string
        cwd?: string
        data?: string
        code?: number | string | null
        message?: string
      }
      try {
        message = JSON.parse(event.data) as typeof message
      } catch {
        return
      }
      switch (message.type) {
        case 'open':
          if (
            message.shell === 'cmd' ||
            message.shell === 'powershell' ||
            message.shell === 'pwsh' ||
            message.shell === 'bash'
          ) {
            setShell(message.shell)
          }
          setStatus(translate(WEXORA_PREVIEW_NS, 'readyP0', { p0: (message.cwd ?? '') }))
          break
        case 'data':
          term.write(message.data ?? '')
          break
        case 'exit':
          setStatus(translate(WEXORA_PREVIEW_NS, 'exitedCodeP0', { p0: (message.code ?? '?') }))
          term.write(`\r\n\x1b[33m[进程已退出 code=${message.code ?? '?'}]\x1b[0m\r\n`)
          break
        case 'error': {
          const text = message.message ?? '终端出错'
          setError(text)
          setStatus('连接失败')
          // U-13：按结构化错误码判断（后端 open 拒绝时下发 code: 'needs-approval'），
          // 不再靠中文文案 includes 匹配，后端改英文文案也照样出授权按钮。
          setNeedsApproval(message.code === 'needs-approval')
          break
        }
        default:
          break
      }
    }
    ws.onerror = (): void => {
      setError(translate(WEXORA_PREVIEW_NS, 'terminalConnectionFailed'))
      setStatus('连接失败')
      setBusy(false)
    }
    ws.onclose = (): void => {
      setConnected(false)
      setBusy(false)
      setStatus((current) => (current === '连接失败' ? current : '已断开'))
    }
  }

  useEffect(() => {
    connectRef.current = connect
  })

  // 建 xterm 实例 + 首次连接；卸载时清理。
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace',
      lineHeight: 1.15,
      convertEol: false,
      scrollback: 5000,
      theme: {
        background: '#0c0c0c',
        foreground: '#cccccc',
        cursor: '#cccccc',
        selectionBackground: '#264f78',
      },
    })
    termRef.current = term
    const fit = new FitAddon()
    term.loadAddon(fit)
    fitRef.current = fit
    term.open(host)
    const safeFit = (): void => {
      try {
        if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit()
      } catch {
        /* 容器尚未完成布局时 fit 可能抛错，下一次 ResizeObserver 再补 */
      }
    }
    safeFit()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(safeFit) : null
    observer?.observe(host)

    // 键盘输入 → WS。xterm 的 onData 已经处理了回车 / 退格 / 方向键。
    const inputDisposable = term.onData((data: string) => {
      const ws = wsRef.current
      if (ws === null || ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify({ type: 'write', data }))
    })

    // 尺寸变化 → 通知后端 pty resize。
    const resizeDisposable = term.onResize((size: { cols: number; rows: number }) => {
      const ws = wsRef.current
      if (ws === null || ws.readyState !== WebSocket.OPEN) return
      ws.send(JSON.stringify({ type: 'resize', cols: size.cols, rows: size.rows }))
    })

    connectRef.current('cmd')

    return () => {
      observer?.disconnect()
      fitRef.current = null
      inputDisposable.dispose()
      resizeDisposable.dispose()
      const ws = wsRef.current
      wsRef.current = null
      if (ws !== null && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'close' }))
        ws.close()
      }
      term.dispose()
      termRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- connectRef 只挂载一次，后续会话切换由独立 effect 驱动
  }, [])

  // P2-2：接收代码块「在终端运行（待确认）」预填的命令，写入 pty 输入行但不回车。
  useEffect(() => {
    return registerTerminalPrefillHandler((text) => {
      const ws = wsRef.current
      if (ws === null || ws.readyState !== WebSocket.OPEN) return false
      ws.send(JSON.stringify({ type: 'write', data: text }))
      termRef.current?.focus()
      return true
    })
  }, [])

  // U-13：会话切换时真正重连（工作区 / cwd 变了），而不只是改 ref 里的 sessionId。
  useEffect(() => {
    if (sessionIdRef.current === sessionId) return
    sessionIdRef.current = sessionId
    termRef.current?.clear()
    connectRef.current(shellRef.current)
  }, [sessionId])

  const switchShell = (kind: ShellKind): void => {
    if (busy) return
    setBusy(true)
    termRef.current?.clear()
    termRef.current?.write('\x1b[3J\x1b[H')
    connect(kind)
  }

  const interrupt = (): void => {
    const ws = wsRef.current
    if (ws === null || ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify({ type: 'interrupt' }))
  }

  const clearScreen = (): void => {
    termRef.current?.clear()
    termRef.current?.write('\x1b[3J\x1b[H')
  }

  // 授权后重连：`terminal.approve` 把 run_command 授权给本会话（与 agent
  // 的审批同一份授权表），随后重新 open 即可拿到真 pty。
  const approveAndRun = async (): Promise<void> => {
    setApproving(true)
    setError('')
    try {
      await callPreviewRpc('terminal.approve', { sessionId: sessionIdRef.current ?? '' })
      setNeedsApproval(false)
      connect(shellRef.current)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setStatus(translate(WEXORA_PREVIEW_NS, 'authorizationFailed'))
    } finally {
      setApproving(false)
    }
  }

  return (
    <div className="wxrp-term">
      <div className="wxrp-termBar">
        <div className="wxrp-termShells">
          {(['cmd', 'powershell', 'pwsh', 'bash'] as ShellKind[]).map((kind) => (
            <button
              key={kind}
              type="button"
              className="wxrp-termShell"
              data-active={shell === kind}
              disabled={busy}
              onClick={() => switchShell(kind)}
            >
              {SHELL_LABEL[kind]}
            </button>
          ))}
        </div>
        <div className="wxrp-termActions">
          <button type="button" className="wxrp-termRun" disabled={!connected} onClick={interrupt}>
            {tUi('interrupt')}</button>
          <button type="button" className="wxrp-termRun" onClick={clearScreen}>
            {tUi('clear')}</button>
          <button type="button" className="wxrp-termRun" disabled={busy} onClick={() => connect(shell)}>
            {tUi('reconnect')}</button>
        </div>
      </div>

      <div className="wxrp-termStatus" data-state={connected ? 'on' : 'off'}>
        {connected ? '● ' : '○ '}
        {status}
      </div>

      {error.length > 0 && (
        <p className="wxrp-termHint" style={{ color: 'var(--wx-error)' }}>
          {error}
        </p>
      )}

      {needsApproval && (
        <button
          type="button"
          className="wxrp-termRun"
          disabled={approving}
          onClick={() => void approveAndRun()}
        >
          {approving ? tUi('authorizing') : tUi('authorizeAndRun')}
        </button>
      )}

      <div className="wxrp-termXterm" ref={hostRef} />
    </div>
  )
}
