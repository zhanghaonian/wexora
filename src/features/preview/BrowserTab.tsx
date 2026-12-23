/**
 * 右侧面板 · 浏览器页。
 *
 * 面板内嵌网页（iframe）+ 地址栏 + 前进/后退/刷新/外部打开。
 *
 * 关于「打不开」：
 *   1. `http://` 是一等公民：用户显式写的 http 绝不升级成 https；只有裸域名
 *      才补协议（本机 / 内网补 http，其余补 https）。见 `./browser-url.ts`。
 *   2. 很多站点带 `X-Frame-Options` / `CSP frame-ancestors`，浏览器会拒绝内嵌，
 *      iframe 直接空白且**不报错**（`onError` 不会触发）。所以导航时并行调用
 *      后端 `browser.inspect`：拿到重定向后的最终地址、状态码、是否禁止内嵌、
 *      DNS/连接失败原因，把「空白」变成明确的错误态。
 *   3. 被 frame-ancestors 拒绝时提供「本地代理打开」：后端 `browser.fetch`
 *      取回正文，前端用 `srcDoc` + `<base>` 渲染（不修改 webSecurity）。
 *   4. 超时（默认 6s）仍未收到 `load` 时，保留提示与「外部打开」兜底。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { normalizeUrl } from './browser-url'
import { callPreviewRpc } from './rpc'

interface InspectResult {
  ok: boolean
  url: string
  finalUrl: string
  status: number
  contentType: string
  frameBlocked: boolean
  frameBlockReason?: string
  error?: string
}

interface FetchResult extends InspectResult {
  html: string
  truncated: boolean
}

type Phase = 'idle' | 'loading' | 'loaded' | 'blocked' | 'failed' | 'timeout'

/** 站点是否明显不能内嵌（用于提前提示，不替代探测 / 超时检测）。 */
const FRAME_BLOCK_HINT = '这个站点可能禁止内嵌（X-Frame-Options / CSP frame-ancestors），面板内会显示空白。'

const LOAD_TIMEOUT_MS = 6000
/** 探测已报网络错误时，给 iframe 的宽限时间；超时仍无 load 才显示错误。 */
const PROBE_ERROR_MS = 2500
/** 这些错误是确定性的（DNS / 拒连 / TLS），iframe 也一定会失败，直接报错。 */
const HARD_FAIL_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
])

/**
 * 给代理取回的 HTML 注入 `<base>`，让相对链接 / 子资源指向原站。
 *
 * 必须先删掉页面自带的 `<base>`：浏览器只用文档里的**第一个** `<base>`，
 * 很多 SPA（如 MinIO Console）会写 `<base href="/">`，留着它相对资源就会
 * 落到应用自己的源上，页面只剩白屏 / 加载动画。
 */
function withBaseTag(html: string, base: string): string {
  const safe = base.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  const tag = `<base href="${safe}">`
  const withoutBase = html.replace(/<base\b[^>]*>/gi, '')
  const head = withoutBase.match(/<head[^>]*>/i)
  if (head !== null && head[0] !== undefined) return withoutBase.replace(head[0], `${head[0]}${tag}`)
  // 没有 <head> 时插到 <html> 之后；再不行才前置（不能插到 <!doctype> 之前，
  // 那会让文档进入 quirks 模式）。
  const htmlTag = withoutBase.match(/<html[^>]*>/i)
  if (htmlTag !== null && htmlTag[0] !== undefined) return withoutBase.replace(htmlTag[0], `${htmlTag[0]}${tag}`)
  return `${tag}${withoutBase}`
}

/** `file:///C:/path` → `C:\path`（交给主进程用系统资源管理器打开）。 */
function filePathOf(url: string): string {
  try {
    const parsed = new URL(url)
    const path = decodeURIComponent(parsed.pathname)
    return path.replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\')
  } catch {
    return ''
  }
}

export function BrowserTab({ url }: { url?: string }): React.JSX.Element {
  const [draft, setDraft] = useState(url ?? '')
  const [current, setCurrent] = useState(normalizeUrl(url ?? ''))
  const [phase, setPhase] = useState<Phase>('idle')
  const [finalUrl, setFinalUrl] = useState('')
  const [blockReason, setBlockReason] = useState('')
  const [failure, setFailure] = useState('')
  /** 探测到的网络错误：先不立刻报错，等短超时后仍无 load 才显示（避免误报）。 */
  const [probeError, setProbeError] = useState('')
  const [notice, setNotice] = useState('')
  const [proxy, setProxy] = useState<{ url: string; html: string } | null>(null)
  const [proxyBusy, setProxyBusy] = useState(false)
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 探测结果序号：只采纳最后一次导航的结果。 */
  const probeSeqRef = useRef(0)
  /** 探测发现 frame-ancestors 拒绝时自动走代理；用 ref 避免定义顺序问题。 */
  const openProxyRef = useRef<() => Promise<void>>(async () => undefined)

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => clearTimer, [clearTimer])

  /**
   * 并行探测：重定向 / 禁止内嵌 / 网络错误。
   *
   * 后端离线时调用会 reject，这里静默忽略（iframe 仍会尝试加载）。
   */
  const probe = useCallback(async (target: string, seq: number): Promise<void> => {
    if (!/^https?:\/\//i.test(target)) return
    try {
      const result = await callPreviewRpc<InspectResult>('browser.inspect', { url: target })
      if (seq !== probeSeqRef.current) return
      if (result.error !== undefined && result.error.length > 0 && !result.ok) {
        // DNS / 拒连 / TLS 这类错误是确定性的：iframe 也一定会失败，直接报错。
        // 超时则可能只是探测比页面慢，给 iframe 2.5s 宽限再升级。
        const code = (result.error.match(/\(([A-Z_]+)\)\s*$/) ?? [])[1] ?? ''
        const hardFail = HARD_FAIL_CODES.has(code)
        setProbeError(result.error)
        if (hardFail) {
          setPhase('failed')
          clearTimer()
          return
        }
        clearTimer()
        timerRef.current = setTimeout(() => {
          setPhase((prev) => (prev === 'loading' ? 'failed' : prev))
        }, PROBE_ERROR_MS)
        return
      }
      if (result.frameBlocked) {
        const reason = result.frameBlockReason ?? 'X-Frame-Options / CSP frame-ancestors'
        // 重定向后的最终地址也要说清楚：很多站点（如 MinIO 根路径）会 307 到
        // 另一个端口，用户看到的 URL 和真正被拦的页面不是同一个。
        setBlockReason(
          result.finalUrl.length > 0 && result.finalUrl !== target
            ? `${reason}（已重定向到 ${result.finalUrl}）`
            : reason,
        )
        setPhase('blocked')
        clearTimer()
        // 直连 iframe 一定会被拒（XFO / frame-ancestors 是浏览器强制的），
        // 直接走本地代理，用户不用多点一次。
        void openProxyRef.current()
        return
      }
      if (result.finalUrl.length > 0 && result.finalUrl !== target) {
        setFinalUrl(result.finalUrl)
      }
      if (result.contentType.length > 0 && !/html|xml|text/i.test(result.contentType)) {
        setNotice(`该地址返回 ${result.contentType}，可能无法在面板内显示。`)
      }
    } catch {
      /* 后端离线 / 方法不存在：交给 iframe + 超时提示 */
    }
  }, [clearTimer])

  const beginLoad = useCallback((next: string, pushHistory: boolean): void => {
    setFailure('')
    setBlockReason('')
    setProbeError('')
    setNotice('')
    setFinalUrl('')
    setProxy(null)
    setCurrent(next)
    setDraft(next)
    setPhase('loading')
    clearTimer()
    timerRef.current = setTimeout(() => {
      setPhase((prev) => (prev === 'loading' ? 'timeout' : prev))
    }, LOAD_TIMEOUT_MS)
    if (pushHistory) {
      setHistory((prev) => [...prev.slice(0, historyIndex + 1), next])
      setHistoryIndex((prev) => prev + 1)
    }
    // 每次导航都递增序号，让上一次导航的探测结果失效（包括 file:// 这种
    // 不发起探测的导航）。
    const seq = ++probeSeqRef.current
    void probe(next, seq)
  }, [clearTimer, historyIndex, probe])

  /**
   * 从指南页 / 工具页带 URL 进来时加载它。
   *
   * 首次挂载也要走一遍：`current` 的初值已经是 url，但 phase 还是 idle，
   * 不走 beginLoad 就不会有探测（frame-ancestors 检测）与加载遮罩。
   */
  const initialUrlRef = useRef(true)
  useEffect(() => {
    const next = normalizeUrl(url ?? '')
    const first = initialUrlRef.current
    initialUrlRef.current = false
    if (next.length === 0) return
    if (first || next !== current) beginLoad(next, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url])

  const navigate = useCallback((raw: string, opts?: { pushHistory?: boolean }): void => {
    const next = normalizeUrl(raw)
    if (next.length === 0) {
      probeSeqRef.current += 1
      setFailure('无法识别的网址：只支持 http://、https://、file:// 与 about:')
      setPhase('failed')
      return
    }
    if (/^file:\/\//i.test(next)) {
      // Chromium 禁止 http 页面加载 file:// 子框架，硬塞只会得到空白。
      probeSeqRef.current += 1
      clearTimer()
      setCurrent(next)
      setDraft(next)
      setPhase('failed')
      setFailure('本地文件（file://）不能嵌在应用页面里，请用系统资源管理器打开。')
      return
    }
    beginLoad(next, opts?.pushHistory !== false)
  }, [beginLoad, clearTimer])

  const go = (delta: number): void => {
    const target = historyIndex + delta
    if (target < 0 || target >= history.length) return
    setHistoryIndex(target)
    beginLoad(history[target], false)
  }

  const reload = (): void => {
    if (current.length === 0) return
    beginLoad(current, false)
  }

  const openExternal = (): void => {
    const next = normalizeUrl(draft.length > 0 ? draft : current)
    if (next.length === 0) return
    setFailure('')
    void callPreviewRpc<{ ok: boolean; url: string }>('browser.open', { url: next }).catch((err: unknown) => {
      setFailure(err instanceof Error ? err.message : String(err))
    })
  }

  /**
   * 本地代理兜底：绕开 frame-ancestors。
   *
   * 优先走主进程的独立源反向代理（`browserProxyPort`）：页面跑在代理源上，
   * XFO / frame-ancestors 不生效，`localStorage` / cookie 可用，且不能读写
   * 应用的 DOM / `/api`。桥不可用（浏览器 dev）时退回 `browser.fetch` +
   * `srcDoc` 的旧方案。
   */
  const openProxy = async (): Promise<void> => {
    const target = current
    if (target.length === 0 || !/^https?:\/\//i.test(target)) return
    setProxyBusy(true)
    setFailure('')
    const bridge = (
      window as unknown as {
        wexora?: { serverInfo?: () => Promise<{ browserProxyPort?: number }> }
      }
    ).wexora
    try {
      const info = await bridge?.serverInfo?.()
      const port = info?.browserProxyPort ?? 0
      if (port > 0) {
        setProxy({ url: `http://127.0.0.1:${port}/page?url=${encodeURIComponent(target)}`, html: '' })
        setPhase('loaded')
        setBlockReason('')
        setProbeError('')
        setNotice('本地代理模式：页面经本机转发，登录态 / 复杂脚本可能不可用。')
        clearTimer()
        return
      }
    } catch {
      /* 桥不可用：退回 srcDoc 方案 */
    }
    try {
      const result = await callPreviewRpc<FetchResult>('browser.fetch', { url: target })
      if (result.html.length > 0) {
        setProxy({ html: result.html, url: result.finalUrl.length > 0 ? result.finalUrl : target })
        setPhase('loaded')
        setBlockReason('')
        setProbeError('')
        setNotice('本地代理模式：页面经本机转发，登录态 / 复杂脚本可能不可用。')
        clearTimer()
      } else if (result.truncated) {
        setFailure('页面超过 2MB，无法通过本地代理加载。')
      } else if (result.contentType.length > 0 && !/html|xml|text/i.test(result.contentType)) {
        setFailure(`该地址返回 ${result.contentType}，不是可代理渲染的文本页面。`)
      } else {
        setFailure(result.error ?? `本地代理取回失败（HTTP ${result.status}）`)
      }
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err))
    } finally {
      setProxyBusy(false)
    }
  }
  // 探测分支（probe）在 openProxy 定义之前，通过 ref 调用它。
  openProxyRef.current = openProxy

  const openLocalFile = (): void => {
    const target = filePathOf(current)
    const bridge = (window as unknown as { wexora?: { openPath?: (p: string) => Promise<boolean> } }).wexora
    if (target.length === 0 || bridge?.openPath === undefined) {
      setFailure('无法解析该本地路径。')
      return
    }
    void bridge.openPath(target).then((ok) => {
      if (!ok) setFailure('打开失败，请检查路径是否存在。')
    })
  }

  const canBack = historyIndex > 0
  const canForward = historyIndex >= 0 && historyIndex < history.length - 1
  const isHttp = /^https?:\/\//i.test(current)
  const isFile = /^file:\/\//i.test(current)
  const mixedContent = window.location.protocol === 'https:' && /^http:\/\//i.test(current)
  const shownFailure =
    failure.length > 0
      ? failure
      : phase === 'failed' && probeError.length > 0
        ? `无法访问：${probeError}`
        : ''
  const showWarning = blockReason.length > 0 || shownFailure.length > 0
  const proxyActive = proxy !== null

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
            placeholder="输入网址，例如 example.com 或 http://127.0.0.1:8899"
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

      {finalUrl.length > 0 && finalUrl !== current && (
        <p className="wxrp-browserStatus">
          已重定向到 <span className="wxrp-browserStatusUrl" title={finalUrl}>{finalUrl}</span>
          <button type="button" className="wxrp-browserLink" onClick={() => navigate(finalUrl, { pushHistory: false })}>
            用最终地址
          </button>
        </p>
      )}

      {notice.length > 0 && !showWarning && <p className="wxrp-browserStatus">{notice}</p>}

      {showWarning && (
        <div className="wxrp-browserWarn" role="alert">
          <p className="wxrp-browserWarnText">
            {blockReason.length > 0 ? `站点禁止内嵌：${blockReason}` : shownFailure}
          </p>
          <div className="wxrp-browserWarnActions">
            <button type="button" className="wxrp-browserGo" onClick={openExternal}>
              外部打开
            </button>
            {isHttp && !proxyActive && (
              <button type="button" className="wxrp-browserGo" disabled={proxyBusy} onClick={() => void openProxy()}>
                {proxyBusy ? '正在取回…' : '用本地代理打开'}
              </button>
            )}
            {proxyActive && (
              <button type="button" className="wxrp-browserGo" onClick={() => beginLoad(current, false)}>
                返回直连
              </button>
            )}
            {/^file:\/\//i.test(current) && (
              <button type="button" className="wxrp-browserGo" onClick={openLocalFile}>
                用系统打开
              </button>
            )}
          </div>
        </div>
      )}

      {mixedContent && !showWarning && (
        <div className="wxrp-browserStatus">
          <span>当前页面是 HTTPS，浏览器会拦截 HTTP 内嵌。</span>
          <button type="button" className="wxrp-browserLink" disabled={proxyBusy} onClick={() => void openProxy()}>
            {proxyBusy ? '正在取回…' : '用本地代理打开'}
          </button>
        </div>
      )}

      {current.length === 0 ? (
        <div className="wxrp-browserEmpty">
          <p>输入网址后点「前往」在面板内打开，或点「外部打开」用系统浏览器打开。</p>
          <p className="wxrp-browserEmptyHint">
            http:// 与 https:// 都支持；裸域名默认 https，本机地址（localhost / 127.0.0.1 / 内网 IP）默认 http。
          </p>
          <p className="wxrp-browserEmptyHint">{FRAME_BLOCK_HINT}</p>
        </div>
      ) : (
        <div className="wxrp-browserStage">
          {isFile ? (
            <div className="wxrp-browserEmpty">
              <p>本地文件（file://）不能嵌在应用页面里，这是浏览器的安全限制。</p>
              <button type="button" className="wxrp-browserGo" onClick={openLocalFile}>
                用系统打开
              </button>
            </div>
          ) : proxyActive ? (
            proxy.html.length > 0 ? (
              // 浏览器 dev / 无壳：srcDoc 兜底（opaque origin，SPA 可能白屏）。
              <iframe
                key={`proxy-doc:${proxy.url}`}
                className="wxrp-browserFrame"
                title="浏览器（本地代理）"
                srcDoc={withBaseTag(proxy.html, proxy.url)}
                sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
              />
            ) : (
              // 主进程反向代理：独立源，XFO / frame-ancestors 不生效，
              // localStorage / cookie 可用，且与应�用源隔离。
              <iframe
                key={`proxy-src:${proxy.url}`}
                className="wxrp-browserFrame"
                title="浏览器（本地代理）"
                src={proxy.url}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
              />
            )
          ) : (
            <iframe
              key={current}
              className="wxrp-browserFrame"
              src={current}
              title="浏览器"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
              onLoad={() => {
                clearTimer()
                setProbeError('')
                // 探测已经判定「禁止内嵌 / 失败」时不要被 load 事件覆盖。
                setPhase((prev) => (prev === 'loading' || prev === 'timeout' ? 'loaded' : prev))
              }}
            />
          )}

          {phase === 'loading' && (
            <div className="wxrp-browserOverlay">
              <span className="wxrp-browserSpinner" aria-hidden="true" />
              <span>正在加载 {current}</span>
            </div>
          )}

          {phase === 'timeout' && (
            <div className="wxrp-browserOverlay" data-kind="warn">
              <p className="wxrp-browserOverlayTitle">页面没有加载出来</p>
              <p className="wxrp-browserOverlayText">{FRAME_BLOCK_HINT}</p>
              <div className="wxrp-browserOverlayActions">
                <button type="button" className="wxrp-browserGo" onClick={reload}>
                  重试
                </button>
                {isHttp && (
                  <button type="button" className="wxrp-browserGo" disabled={proxyBusy} onClick={() => void openProxy()}>
                    {proxyBusy ? '正在取回…' : '用本地代理打开'}
                  </button>
                )}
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
