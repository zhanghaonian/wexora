/**
 * 右侧面板 · 浏览器页。
 *
 * 面板内嵌网页（iframe）+ 地址栏 + 前进/后退/刷新/外部打开。
 *
 * 关于「打不开」：很多站点带 `X-Frame-Options` / `CSP frame-ancestors`，
 * 浏览器会拒绝内嵌，iframe 直接空白且**不报错**（`onError` 不会触发）。
 * 所以这里不能只靠 iframe 事件判断成败，而是：
 *   1. 加载时显示「正在加载」遮罩；
 *   2. 超时（默认 6s）后若仍未收到 `load`，提示「站点可能拒绝内嵌」并给出
 *      「外部打开」按钮；
 *   3. 地址栏支持 `about:blank` 与本地文件（`file://`）。
 */

import { useEffect, useRef, useState } from 'react'
import { callPreviewRpc } from './rpc'

/** 补全协议：用户常输 `example.com`，补成 `https://example.com`。 */
function normalizeUrl(raw: string): string {
  const value = raw.trim()
  if (value.length === 0) return ''
  if (/^(https?|file):\/\//i.test(value)) return value
  if (/^about:/i.test(value)) return value
  return `https://${value}`
}

/** 站点是否明显不能内嵌（用于提前提示，不替代超时检测）。 */
const FRAME_BLOCK_HINT = '这个站点可能禁止内嵌（X-Frame-Options / CSP frame-ancestors），面板内会显示空白。'

const LOAD_TIMEOUT_MS = 6000

export function BrowserTab({ url }: { url?: string }): React.JSX.Element {
  const [draft, setDraft] = useState(url ?? '')
  const [current, setCurrent] = useState(normalizeUrl(url ?? ''))
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  // 从指南页带 URL 进来时加载它。
  useEffect(() => {
    const next = normalizeUrl(url ?? '')
    if (next.length > 0 && next !== current) {
      setDraft(next)
      setCurrent(next)
      setHistory((prev) => [...prev, next])
      setHistoryIndex((prev) => prev + 1)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  useEffect(() => clearTimer, [])

  const navigate = (raw: string, opts?: { pushHistory?: boolean }): void => {
    const next = normalizeUrl(raw)
    if (next.length === 0) return
    setError('')
    setDraft(next)
    setCurrent(next)
    setTimedOut(false)
    setLoading(true)
    clearTimer()
    timerRef.current = setTimeout(() => {
      setLoading(false)
      setTimedOut(true)
    }, LOAD_TIMEOUT_MS)
    if (opts?.pushHistory !== false) {
      setHistory((prev) => {
        const trimmed = prev.slice(0, historyIndex + 1)
        return [...trimmed, next]
      })
      setHistoryIndex((prev) => prev + 1)
    }
  }

  const go = (delta: number): void => {
    const target = historyIndex + delta
    if (target < 0 || target >= history.length) return
    const next = history[target]
    setHistoryIndex(target)
    setDraft(next)
    setCurrent(next)
    setTimedOut(false)
    setLoading(true)
    clearTimer()
    timerRef.current = setTimeout(() => {
      setLoading(false)
      setTimedOut(true)
    }, LOAD_TIMEOUT_MS)
  }

  const reload = (): void => {
    if (current.length === 0) return
    navigate(current, { pushHistory: false })
  }

  const openExternal = (): void => {
    const next = normalizeUrl(draft)
    if (next.length === 0) return
    setError('')
    void callPreviewRpc<{ ok: boolean; url: string }>('browser.open', { url: next }).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err))
    })
  }

  const canBack = historyIndex > 0
  const canForward = historyIndex >= 0 && historyIndex < history.length - 1

  return (
    <div className="wxrp-browser">
      <div className="wxrp-browserBar">
        <button
          type="button"
          className="wxrp-browserNav"
          aria-label="后退"
          disabled={!canBack}
          onClick={() => go(-1)}
        >
          <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M7.5 2.5 4 6l3.5 3.5" />
          </svg>
        </button>
        <button
          type="button"
          className="wxrp-browserNav"
          aria-label="前进"
          disabled={!canForward}
          onClick={() => go(1)}
        >
          <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4.5 2.5 8 6l-3.5 3.5" />
          </svg>
        </button>
        <button type="button" className="wxrp-browserNav" aria-label="刷新" disabled={current.length === 0} onClick={reload}>
          <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M10 6a4 4 0 1 1-1.2-2.8M10 2v2.2H7.8" />
          </svg>
        </button>
        <form
          className="wxrp-browserForm"
          onSubmit={(event) => {
            event.preventDefault()
            navigate(draft)
          }}
        >
          <input
            className="wxrp-browserInput"
            value={draft}
            placeholder="输入网址，例如 example.com"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setDraft(current)
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </form>
        <button type="button" className="wxrp-browserGo" onClick={() => navigate(draft)}>
          前往
        </button>
        <button type="button" className="wxrp-browserGo" onClick={openExternal} title="用系统默认浏览器打开">
          外部打开
        </button>
      </div>

      {error.length > 0 && <p className="wxrp-termHint" style={{ color: 'var(--wx-error)' }}>{error}</p>}

      {current.length === 0 ? (
        <div className="wxrp-browserEmpty">
          <p>输入网址后点「前往」在面板内打开，或点「外部打开」用系统浏览器打开。</p>
          <p className="wxrp-browserEmptyHint">{FRAME_BLOCK_HINT}</p>
        </div>
      ) : (
        <div className="wxrp-browserStage">
          <iframe
            key={current}
            ref={iframeRef}
            className="wxrp-browserFrame"
            src={current}
            title="浏览器"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
            onLoad={() => {
              clearTimer()
              setLoading(false)
              setTimedOut(false)
            }}
          />
          {loading && (
            <div className="wxrp-browserOverlay">
              <span className="wxrp-browserSpinner" aria-hidden="true" />
              <span>正在加载 {current}</span>
            </div>
          )}
          {timedOut && (
            <div className="wxrp-browserOverlay" data-kind="warn">
              <p className="wxrp-browserOverlayTitle">页面没有加载出来</p>
              <p className="wxrp-browserOverlayText">{FRAME_BLOCK_HINT}</p>
              <div className="wxrp-browserOverlayActions">
                <button type="button" className="wxrp-browserGo" onClick={reload}>
                  重试
                </button>
                <button type="button" className="wxrp-browserGo" onClick={openExternal}>
                  外部打开
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
