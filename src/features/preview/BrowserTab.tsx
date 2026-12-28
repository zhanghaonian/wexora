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

import { translate , useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { normalizeUrl } from './browser-url'
import { callPreviewRpc } from './rpc'
import { fillComposerDraft } from '@/features/chat/composer-draft-bridge'
import {
  buildPickerScript,
  buildPickerStopScript,
  formatElementFeedbackMarkdown,
  formatRegionFeedbackMarkdown,
  normalizeCropRect,
  parsePickerInboundEvent,
  type PickedElementInfo,
  type RectBox,
} from './element-picker'
import {
  buildConsoleClearScript,
  buildConsoleHookScript,
  buildConsoleReadScript,
  filterConsoleLogs,
  formatConsoleFeedbackMarkdown,
  formatConsoleTime,
  normalizeConsoleSnapshot,
  summarizeConsoleLogs,
  type ConsoleLogEntry,
} from './browser-console'
import { RegionAnnotator, exportAnnotatedDataUrl } from './region-annotator'
import type { DrawStroke } from './region-draw'
import {
  buildTextEditReleaseScript,
  buildTextEditRevertAllScript,
  buildTextEditStartScript,
  buildTextEditStopScript,
  formatTextEditsMarkdown,
  normalizeTextEdits,
  parseTextEditInboundEvent,
  type TextEditEntry,
} from './text-edit'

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
  const tUi = useT(WEXORA_PREVIEW_NS);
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

  const stageRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  const [pickActive, setPickActive] = useState(false)
  const [pickedItems, setPickedItems] = useState<PickedElementInfo[]>([])
  const pickTokenRef = useRef('')
  const [regionSelecting, setRegionSelecting] = useState(false)
  const [dragRect, setDragRect] = useState<RectBox | null>(null)
  const dragStartRef = useRef<{ x: number; y: number } | null>(null)
  const [noteModal, setNoteModal] = useState<
    | { kind: 'elements'; items: PickedElementInfo[]; pageUrl: string }
    | { kind: 'region'; dataUrl: string; width: number; height: number; pageUrl: string }
    | null
  >(null)
  const [noteText, setNoteText] = useState('')
  const [modalError, setModalError] = useState('')
  const [modalBusy, setModalBusy] = useState(false)
  const [regionStrokes, setRegionStrokes] = useState<DrawStroke[]>([])
  const pickedItemsRef = useRef<PickedElementInfo[]>([])
  pickedItemsRef.current = pickedItems

  // Console 日志抓取抽屉
  const [consoleOpen, setConsoleOpen] = useState(false)
  const [consoleLogs, setConsoleLogs] = useState<ConsoleLogEntry[]>([])
  const [consoleFilter, setConsoleFilter] = useState<'all' | 'error'>('all')
  const [consoleNote, setConsoleNote] = useState('')
  const [includePicked, setIncludePicked] = useState(true)
  const [consoleBusy, setConsoleBusy] = useState(false)

  // 静态文字直改（原地改字实时预览 + 生成落源码指令）
  const [textEditActive, setTextEditActive] = useState(false)
  const textEditActiveRef = useRef(false)
  textEditActiveRef.current = textEditActive
  const [textEdits, setTextEdits] = useState<TextEditEntry[]>([])
  const textEditsRef = useRef<TextEditEntry[]>([])
  textEditsRef.current = textEdits
  const textEditTokenRef = useRef('')
  const [textModalOpen, setTextModalOpen] = useState(false)
  const [textModalNote, setTextModalNote] = useState('')
  const [textModalError, setTextModalError] = useState('')
  const [textModalBusy, setTextModalBusy] = useState(false)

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
        setNotice(translate(WEXORA_PREVIEW_NS, 'urlReturnedP0MayNot', { p0: (result.contentType) }))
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
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在 prop url 外部变化时触发加载；内部导航 current/beginLoad 由本函数直接驱动，放入依赖会导致自触发循环
  }, [url])

  const navigate = useCallback((raw: string, opts?: { pushHistory?: boolean }): void => {
    const next = normalizeUrl(raw)
    if (next.length === 0) {
      probeSeqRef.current += 1
      setFailure(translate(WEXORA_PREVIEW_NS, 'unrecognizedUrlOnlyHttpHttps'))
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
      setFailure(translate(WEXORA_PREVIEW_NS, 'localFilesFileCannotBe2'))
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
        wexora?: {
          serverInfo?: () => Promise<{ browserProxyPort?: number }>
          ensureBrowserProxy?: () => Promise<number>
        }
      }
    ).wexora
    try {
      const port = bridge?.ensureBrowserProxy !== undefined
        ? await bridge.ensureBrowserProxy()
        : await bridge?.serverInfo?.().then((info) => info?.browserProxyPort ?? 0) ?? 0
      if (port > 0) {
        setProxy({ url: `http://127.0.0.1:${port}/page?url=${encodeURIComponent(target)}`, html: '' })
        setPhase('loaded')
        setBlockReason('')
        setProbeError('')
        setNotice(translate(WEXORA_PREVIEW_NS, 'localProxyModePageIs'))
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
        setNotice(translate(WEXORA_PREVIEW_NS, 'localProxyModePageIs'))
        clearTimer()
      } else if (result.truncated) {
        setFailure(translate(WEXORA_PREVIEW_NS, 'pageExceeds2mbAndCannot'))
      } else if (result.contentType.length > 0 && !/html|xml|text/i.test(result.contentType)) {
        setFailure(translate(WEXORA_PREVIEW_NS, 'urlReturnedP0WhichIs', { p0: (result.contentType) }))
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

  // ---------------------------------------------------------------- 局部批注（选取元素 / 截图批注）

  const bridgeEval = useCallback(async (script: string): Promise<{ ok: boolean; error?: string; result?: unknown }> => {
    const evalFn = window.wexora?.browserFrameEval
    if (evalFn === undefined) return { ok: false, error: '当前环境没有桌面壳批注桥（请在桌面客户端中使用）' }
    return evalFn({ script })
  }, [])

  const stopTextEditRef = useRef<(openModal: boolean) => Promise<void>>(async () => undefined)

  const stopPicking = useCallback(async (openNote: boolean): Promise<void> => {
    void bridgeEval(buildPickerStopScript())
    pickTokenRef.current = ''
    setPickActive(false)
    const items = pickedItemsRef.current
    if (openNote && items.length > 0) {
      setNoteText('')
      setModalError('')
      setNoteModal({ kind: 'elements', items: [...items], pageUrl: items.at(-1)?.pageUrl || current })
    }
  }, [bridgeEval, current])

  const startOrFinishPicking = useCallback((): void => {
    if (pickActive) {
      void stopPicking(true)
      return
    }
    if (regionSelecting) {
      setRegionSelecting(false)
      setDragRect(null)
      dragStartRef.current = null
    }
    if (textEditActiveRef.current) void stopTextEditRef.current(false)
    if (window.wexora?.browserFrameEval === undefined) {
      setFailure(translate(WEXORA_PREVIEW_NS, 'elementPickingRequiresTheDesktop'))
      return
    }
    const token = `pt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    void bridgeEval(buildPickerScript(token)).then((res) => {
      if (!res.ok) {
        setFailure(translate(WEXORA_PREVIEW_NS, 'cannotStartElementPickingIn', { p0: (res.error ?? '页面可能尚未加载完成') }))
        return
      }
      pickTokenRef.current = token
      pickedItemsRef.current = []
      setPickedItems([])
      setPickActive(true)
      setFailure('')
    })
  }, [bridgeEval, pickActive, regionSelecting, stopPicking])

  const startRegionShot = useCallback((): void => {
    if (window.wexora?.captureRegion === undefined) {
      setFailure(translate(WEXORA_PREVIEW_NS, 'screenshotAnnotationRequiresTheDesktop'))
      return
    }
    if (pickActive) {
      void bridgeEval(buildPickerStopScript())
      pickTokenRef.current = ''
      setPickActive(false)
      pickedItemsRef.current = []
      setPickedItems([])
    }
    if (textEditActiveRef.current) void stopTextEditRef.current(false)
    setRegionStrokes([])
    setFailure('')
    setRegionSelecting(true)
    setDragRect(null)
    dragStartRef.current = null
  }, [bridgeEval, pickActive])

  const stopTextEdit = useCallback(
    async (openModal: boolean): Promise<void> => {
      const res = await bridgeEval(buildTextEditStopScript())
      const raw = (res.result ?? null) as { edits?: unknown } | null
      const next = raw !== null && Array.isArray(raw.edits) ? normalizeTextEdits(raw.edits) : textEditsRef.current
      textEditTokenRef.current = ''
      setTextEditActive(false)
      textEditsRef.current = next
      setTextEdits(next)
      if (openModal && next.length > 0) {
        setTextModalNote('')
        setTextModalError('')
        setTextModalOpen(true)
      }
    },
    [bridgeEval],
  )
  stopTextEditRef.current = stopTextEdit

  const startOrFinishTextEdit = useCallback((): void => {
    if (textEditActive) {
      void stopTextEdit(true)
      return
    }
    if (window.wexora?.browserFrameEval === undefined) {
      setFailure(translate(WEXORA_PREVIEW_NS, 'textEditStartFailed'))
      return
    }
    if (pickActive) void stopPicking(false)
    if (regionSelecting) {
      setRegionSelecting(false)
      setDragRect(null)
      dragStartRef.current = null
    }
    const token = `te-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    void bridgeEval(buildTextEditStartScript(token)).then((res) => {
      if (!res.ok) {
        setFailure(translate(WEXORA_PREVIEW_NS, 'textEditStartFailed'))
        return
      }
      textEditTokenRef.current = token
      setTextEditActive(true)
      setFailure('')
      setNotice('')
    })
  }, [bridgeEval, pickActive, regionSelecting, stopPicking, stopTextEdit, textEditActive])

  const cancelTextEdit = useCallback((): void => {
    void bridgeEval(buildTextEditRevertAllScript()).then(() => {
      void bridgeEval(buildTextEditStopScript()).then(() => {
        textEditTokenRef.current = ''
        textEditsRef.current = []
        setTextEdits([])
        setTextEditActive(false)
        setTextModalOpen(false)
      })
    })
  }, [bridgeEval])

  const revertAllTextEdits = useCallback((): void => {
    void bridgeEval(buildTextEditRevertAllScript()).then(() => {
      textEditsRef.current = []
      setTextEdits([])
      setNotice(translate(WEXORA_PREVIEW_NS, 'textEditRevertedToast'))
    })
  }, [bridgeEval])

  const openTextEditSummary = useCallback((): void => {
    if (textEditsRef.current.length === 0) return
    setTextModalNote('')
    setTextModalError('')
    setTextModalOpen(true)
  }, [])

  // iframe 内文案试改结果实时回传；Esc 退出直改但保留当前预览文字。
  useEffect(() => {
    if (!textEditActive) return undefined
    const onMessage = (e: MessageEvent): void => {
      const parsed = parseTextEditInboundEvent(e.source, frameRef.current?.contentWindow, e.data, textEditTokenRef.current)
      if (parsed === null) return
      if (parsed.kind === 'edits') setTextEdits(parsed.edits)
      else if (parsed.kind === 'cancelled') void stopTextEdit(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void stopTextEdit(false)
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('keydown', onKey)
    }
  }, [textEditActive, stopTextEdit])

  const submitTextEditModal = async (mode: 'draft' | 'send'): Promise<void> => {
    if (textModalBusy) return
    setTextModalBusy(true)
    setTextModalError('')
    const text = formatTextEditsMarkdown(textEditsRef.current, current, textModalNote)
    const res = await fillComposerDraft(undefined, text, [], mode)
    setTextModalBusy(false)
    if (!res.ok) {
      setTextModalError(res.reason ?? translate(WEXORA_PREVIEW_NS, 'consoleFillFailed'))
      return
    }
    // 保留预览 DOM 中的新文案供对照，仅清除内部跟踪与绿色虚线标记。
    void bridgeEval(buildTextEditReleaseScript())
    textEditsRef.current = []
    setTextEdits([])
    setTextModalNote('')
    setTextModalOpen(false)
    setNotice(translate(WEXORA_PREVIEW_NS, mode === 'send' ? 'textEditSentSendToast' : 'textEditSentDraftToast'))
  }

  // iframe 内通过 postMessage 回传选中元素；校验 event.source 与 token 防伪造。
  useEffect(() => {
    if (!pickActive) return undefined
    const onMessage = (e: MessageEvent): void => {
      const parsed = parsePickerInboundEvent(e.source, frameRef.current?.contentWindow, e.data, pickTokenRef.current)
      if (parsed === null) return
      if (parsed.kind === 'element') {
        setPickedItems((prev) =>
          prev.some((item) => item.selector === parsed.element.selector)
            ? prev
            : [...prev, parsed.element],
        )
      } else if (parsed.kind === 'cancelled') {
        void stopPicking(true)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') void stopPicking(true)
    }
    window.addEventListener('message', onMessage)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('keydown', onKey)
    }
  }, [pickActive, stopPicking])

  // 框选模式下的 Esc 取消。
  useEffect(() => {
    if (!regionSelecting) return undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setRegionSelecting(false)
        setDragRect(null)
        dragStartRef.current = null
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [regionSelecting])

  const onFrameLoad = (): void => {
    if (pickActive && pickTokenRef.current.length > 0) {
      void bridgeEval(buildPickerScript(pickTokenRef.current))
    }
    // 每次页面加载后注入 Console hook（幂等），从头捕获启动期报错
    void bridgeEval(buildConsoleHookScript())
    if (textEditActive && textEditTokenRef.current.length > 0) {
      void bridgeEval(buildTextEditStartScript(textEditTokenRef.current))
    }
  }

  const readConsoleNow = useCallback(async (): Promise<void> => {
    const evalFn = window.wexora?.browserFrameEval
    if (evalFn === undefined) return
    try {
      const res = await evalFn({ script: buildConsoleReadScript() })
      if (!res.ok) return
      const snap = normalizeConsoleSnapshot(res.result)
      if (!snap.installed) {
        void bridgeEval(buildConsoleHookScript())
        return
      }
      setConsoleLogs(snap.logs)
    } catch {
      /* 页面跳转中 frame 暂不可达，下轮再读 */
    }
  }, [bridgeEval])

  // 每 2s 轮询一次页面内 Console 快照，同时把工具行上的错误数徽标保持实时。
  useEffect(() => {
    if (current.length === 0 || window.wexora?.browserFrameEval === undefined) return undefined
    void bridgeEval(buildConsoleHookScript())
    const timer = window.setInterval(() => {
      if (document.hidden && !consoleOpen) return
      void readConsoleNow()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [current, consoleOpen, bridgeEval, readConsoleNow])

  const toggleConsole = useCallback((): void => {
    setConsoleOpen((prev) => {
      const next = !prev
      if (next) {
        void bridgeEval(buildConsoleHookScript()).then(() => void readConsoleNow())
      }
      return next
    })
  }, [bridgeEval, readConsoleNow])

  const clearConsoleLogs = useCallback(async (): Promise<void> => {
    await bridgeEval(buildConsoleClearScript())
    setConsoleLogs([])
  }, [bridgeEval])

  const sendConsoleToComposer = async (mode: 'draft' | 'send'): Promise<void> => {
    if (consoleBusy) return
    const visible = filterConsoleLogs(consoleLogs, consoleFilter)
    const attachElements = includePicked && pickedItems.length > 0
    if (visible.length === 0 && !attachElements) return
    setConsoleBusy(true)
    const text = formatConsoleFeedbackMarkdown({
      pageUrl: current,
      logs: visible,
      note: consoleNote,
      includeElements: attachElements,
      elements: pickedItems,
    })
    const res = await fillComposerDraft(undefined, text, [], mode)
    setConsoleBusy(false)
    if (!res.ok) {
      setFailure(res.reason ?? tUi('consoleFillFailed'))
      return
    }
    if (visible.length > 0) await clearConsoleLogs()
    setConsoleNote('')
    setNotice(mode === 'send' ? tUi('consoleSentToastSend') : tUi('consoleSentToastDraft'))
    if (mode === 'send') setConsoleOpen(false)
  }

  const [busyShot, setBusyShot] = useState(false)

  const submitNoteModal = async (mode: 'draft' | 'send'): Promise<void> => {
    if (noteModal === null || modalBusy) return
    setModalBusy(true)
    setModalError('')
    let regionImage: string | null = null
    if (noteModal.kind === 'region') {
      try {
        regionImage = await exportAnnotatedDataUrl(noteModal.dataUrl, regionStrokes)
      } catch {
        regionImage = noteModal.dataUrl
      }
    }
    const text =
      noteModal.kind === 'elements'
        ? formatElementFeedbackMarkdown(noteModal.items, noteModal.pageUrl, noteText)
        : formatRegionFeedbackMarkdown(noteModal.pageUrl, noteModal.width, noteModal.height, noteText, regionStrokes.length)
    const images = regionImage !== null ? [regionImage] : []
    const res = await fillComposerDraft(undefined, text, images, mode)
    setModalBusy(false)
    if (!res.ok) {
      setModalError(res.reason ?? '填入输入框失败')
      return
    }
    setNoteModal(null)
    setNoteText('')
    setRegionStrokes([])
    pickedItemsRef.current = []
    setPickedItems([])
    setNotice(mode === 'send' ? '批注与截图已填入输入框并发送给模型' : '批注已填入输入框，可继续补充后发送')
  }

  const openLocalFile = (): void => {
    const target = filePathOf(current)
    const bridge = (window as unknown as { wexora?: { openPath?: (p: string) => Promise<boolean> } }).wexora
    if (target.length === 0 || bridge?.openPath === undefined) {
      setFailure(translate(WEXORA_PREVIEW_NS, 'cannotResolveThisLocalPath'))
      return
    }
    void bridge.openPath(target).then((ok) => {
      if (!ok) setFailure(translate(WEXORA_PREVIEW_NS, 'openFailedCheckWhetherThe'))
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
          aria-label={tUi('back')}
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
          aria-label={tUi('forward')}
          disabled={!canForward}
          onClick={() => go(1)}
        >
          <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4.5 2.5 8 6l-3.5 3.5" />
          </svg>
        </button>
        <button type="button" className="wxrp-browserNav" aria-label={tUi('refresh')} disabled={current.length === 0} onClick={reload}>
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
            placeholder={tUi('enterAUrlEG')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setDraft(current)
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </form>
        <button type="button" className="wxrp-browserGo" onClick={() => navigate(draft)}>
          {tUi('go')}</button>
        <button type="button" className="wxrp-browserGo" onClick={openExternal} title={tUi('openInDefaultSystemBrowser')}>
          {tUi('openExternally')}</button>
      </div>

      {current.length > 0 && (
        <div className="wxrp-browserToolsRow">
          <button
            type="button"
            className="wxrp-toolChip"
            data-active={pickActive || undefined}
            disabled={busyShot}
            onClick={startOrFinishPicking}
            title={tUi('clickElementsInTheEmbedded')}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="8" cy="8" r="4.2" />
              <path d="M8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3" strokeLinecap="round" />
            </svg>
            {pickActive ? `完成选取 (${pickedItems.length})` : tUi('pickElements')}
          </button>
          <button
            type="button"
            className="wxrp-toolChip"
            data-active={regionSelecting || undefined}
            disabled={busyShot}
            onClick={startRegionShot}
            title={tUi('dragToCaptureAPage')}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4.5 1.5v10a1 1 0 0 0 1 1h10M1.5 4.5h10a1 1 0 0 1 1 1v10" />
            </svg>
            {busyShot ? tUi('capturing') : tUi('screenshotAnnotation')}
          </button>
          <button
            type="button"
            className="wxrp-toolChip wxrp-textEditChip"
            data-active={textEditActive || undefined}
            onClick={startOrFinishTextEdit}
            title={tUi('textEditTitle')}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 12.5h10M4.5 11L11 4.5l1.5 1.5L6 12.5H4.5V11z" />
            </svg>
            {tUi('textEditBtn')}
          </button>
          <button
            type="button"
            className="wxrp-toolChip wxrp-consoleChip"
            data-active={consoleOpen || undefined}
            onClick={toggleConsole}
            title={tUi('consoleCaptureTitle')}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="3" width="12" height="10" rx="2" />
              <path d="M5 7l2 2-2 2M8.5 11H11" />
            </svg>
            {tUi('consoleCaptureBtn')}
            {summarizeConsoleLogs(consoleLogs).errors > 0 && (
              <span className="wxrp-consoleErrBadge">{summarizeConsoleLogs(consoleLogs).errors}</span>
            )}
          </button>
          <span className="wxrp-browserToolsHint">
            {consoleOpen
              ? tUi('consoleDrawerHint')
              : textEditActive
                ? tUi('textEditHint')
                : pickActive
                  ? tUi('clickPageElementsToAdd')
                  : regionSelecting
                    ? tUi('holdLeftMouseButtonAnd')
                    : tUi('pointToEditAnnotationsFill')}
          </span>
        </div>
      )}

      {finalUrl.length > 0 && finalUrl !== current && (
        <p className="wxrp-browserStatus">
          {tUi('redirectedTo')}{' '}<span className="wxrp-browserStatusUrl" title={finalUrl}>{finalUrl}</span>
          <button type="button" className="wxrp-browserLink" onClick={() => navigate(finalUrl, { pushHistory: false })}>
            {tUi('useFinalUrl')}</button>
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
              {tUi('openExternally')}</button>
            {isHttp && !proxyActive && (
              <button type="button" className="wxrp-browserGo" disabled={proxyBusy} onClick={() => void openProxy()}>
                {proxyBusy ? tUi('fetching') : tUi('openViaLocalProxy')}
              </button>
            )}
            {proxyActive && (
              <button type="button" className="wxrp-browserGo" onClick={() => beginLoad(current, false)}>
                {tUi('backToDirectConnection')}</button>
            )}
            {/^file:\/\//i.test(current) && (
              <button type="button" className="wxrp-browserGo" onClick={openLocalFile}>
                {tUi('openWithSystem')}</button>
            )}
          </div>
        </div>
      )}

      {mixedContent && !showWarning && (
        <div className="wxrp-browserStatus">
          <span>{tUi('currentPageIsHttpsSo')}</span>
          <button type="button" className="wxrp-browserLink" disabled={proxyBusy} onClick={() => void openProxy()}>
            {proxyBusy ? tUi('fetching') : tUi('openViaLocalProxy')}
          </button>
        </div>
      )}

      {current.length === 0 ? (
        <div className="wxrp-browserEmpty">
          <p>{tUi('enterAUrlAndClick')}</p>
          <p className="wxrp-browserEmptyHint">
            {tUi('bothHttpAndHttpsAre')}</p>
          <p className="wxrp-browserEmptyHint">{FRAME_BLOCK_HINT}</p>
        </div>
      ) : (
        <div className="wxrp-browserStage" ref={stageRef}>
          {isFile ? (
            <div className="wxrp-browserEmpty">
              <p>{tUi('localFilesFileCannotBe')}</p>
              <button type="button" className="wxrp-browserGo" onClick={openLocalFile}>
                {tUi('openWithSystem')}</button>
            </div>
          ) : proxyActive ? (
            proxy.html.length > 0 ? (
              // 浏览器 dev / 无壳：srcDoc 兜底（opaque origin，SPA 可能白屏）。
              <iframe
                key={`proxy-doc:${proxy.url}`}
                ref={frameRef}
                className="wxrp-browserFrame"
                title={tUi('browserLocalProxy')}
                srcDoc={withBaseTag(proxy.html, proxy.url)}
                sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
                onLoad={onFrameLoad}
              />
            ) : (
              // 主进程反向代理：独立源，XFO / frame-ancestors 不生效，
              // localStorage / cookie 可用，且与应用源隔离。
              <iframe
                key={`proxy-src:${proxy.url}`}
                ref={frameRef}
                className="wxrp-browserFrame"
                title={tUi('browserLocalProxy')}
                src={proxy.url}
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
                onLoad={onFrameLoad}
              />
            )
          ) : (
            <iframe
              key={current}
              ref={frameRef}
              className="wxrp-browserFrame"
              src={current}
              title={tUi('browser')}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
              onLoad={() => {
                clearTimer()
                setProbeError('')
                onFrameLoad()
                // 探测已经判定「禁止内嵌 / 失败」时不要被 load 事件覆盖。
                setPhase((prev) => (prev === 'loading' || prev === 'timeout' ? 'loaded' : prev))
              }}
            />
          )}

          {phase === 'loading' && (
            <div className="wxrp-browserOverlay">
              <span className="wxrp-browserSpinner" aria-hidden="true" />
              <span>{tUi('loading')}{' '}{current}</span>
            </div>
          )}

          {phase === 'timeout' && (
            <div className="wxrp-browserOverlay" data-kind="warn">
              <p className="wxrp-browserOverlayTitle">{tUi('pageFailedToLoad')}</p>
              <p className="wxrp-browserOverlayText">{FRAME_BLOCK_HINT}</p>
              <div className="wxrp-browserOverlayActions">
                <button type="button" className="wxrp-browserGo" onClick={reload}>
                  {tUi('retry')}</button>
                {isHttp && (
                  <button type="button" className="wxrp-browserGo" disabled={proxyBusy} onClick={() => void openProxy()}>
                    {proxyBusy ? tUi('fetching') : tUi('openViaLocalProxy')}
                  </button>
                )}
                <button type="button" className="wxrp-browserGo" onClick={openExternal}>
                  {tUi('openExternally')}</button>
              </div>
            </div>
          )}

          {pickActive && (
            <div className="wxrp-pickBar">
              <span>{tUi('selected')}{' '}{pickedItems.length} {tUi('elementsEscToFinish')}</span>
              <button
                type="button"
                className="wxrp-pickBarBtn"
                data-primary="true"
                disabled={pickedItems.length === 0}
                onClick={() => void stopPicking(true)}
              >
                {tUi('done')}</button>
              <button
                type="button"
                className="wxrp-pickBarBtn"
                onClick={() => {
                  pickedItemsRef.current = []
                  setPickedItems([])
                  void stopPicking(false)
                }}
              >
                {tUi('cancel')}</button>
            </div>
          )}

          {textEditActive && (
            <div className="wxrp-pickBar wxrp-textEditBar" data-wexora-text-edit-bar="">
              <span>{tUi('textEditBarLabel', { count: textEdits.length })}</span>
              <button
                type="button"
                className="wxrp-pickBarBtn"
                disabled={textEdits.length === 0}
                onClick={revertAllTextEdits}
              >
                {tUi('textEditRevertAll')}
              </button>
              <button
                type="button"
                className="wxrp-pickBarBtn"
                data-primary="true"
                onClick={() => void stopTextEdit(true)}
              >
                {tUi('textEditDone')}
              </button>
              <button
                type="button"
                className="wxrp-pickBarBtn"
                onClick={cancelTextEdit}
              >
                {tUi('cancel')}
              </button>
            </div>
          )}

          {!textEditActive && !pickActive && textEdits.length > 0 && (
            <div className="wxrp-pickBar wxrp-textEditSummaryBar" data-wexora-text-edit-summary="">
              <span>{tUi('textEditSummaryText', { count: textEdits.length })}</span>
              <button type="button" className="wxrp-pickBarBtn" onClick={revertAllTextEdits}>
                {tUi('textEditRestoreOriginal')}
              </button>
              <button type="button" className="wxrp-pickBarBtn" data-primary="true" onClick={openTextEditSummary}>
                {tUi('textEditOpenSummary')}
              </button>
            </div>
          )}

          {regionSelecting && (
            <div
              className="wxrp-regionOverlay"
              onMouseDown={(e) => {
                if (e.button !== 0 || stageRef.current === null) return
                const sr = stageRef.current.getBoundingClientRect()
                const sx = e.clientX - sr.left
                const sy = e.clientY - sr.top
                dragStartRef.current = { x: sx, y: sy }
                setDragRect({ x: sx, y: sy, width: 0, height: 0 })
              }}
              onMouseMove={(e) => {
                const start = dragStartRef.current
                if (start === null || stageRef.current === null) return
                const sr = stageRef.current.getBoundingClientRect()
                setDragRect(normalizeCropRect(start.x, start.y, e.clientX - sr.left, e.clientY - sr.top, sr.width, sr.height))
              }}
              onMouseUp={(e) => {
                const start = dragStartRef.current
                if (start === null || stageRef.current === null) return
                const sr = stageRef.current.getBoundingClientRect()
                const finalRect = normalizeCropRect(start.x, start.y, e.clientX - sr.left, e.clientY - sr.top, sr.width, sr.height)
                setDragRect(finalRect)
                dragStartRef.current = null
                if (finalRect.width >= 12 && finalRect.height >= 12) {
                  setDragRect(null)
                  void (async () => {
                    setRegionSelecting(false)
                    const cap = window.wexora?.captureRegion
                    if (cap === undefined) {
                      setFailure(translate(WEXORA_PREVIEW_NS, 'screenshotBridgeUnavailable'))
                      return
                    }
                    // 等 React 卸载蓝色虚线框与顶部提示条并绘制一帧后再截屏，避免把批注 UI 截进图片。
                    await new Promise<void>((resolve) => {
                      window.requestAnimationFrame(() => {
                        window.requestAnimationFrame(() => resolve())
                      })
                    })
                    setBusyShot(true)
                    try {
                      const res = await cap({
                        x: Math.round(sr.left + finalRect.x),
                        y: Math.round(sr.top + finalRect.y),
                        width: Math.round(finalRect.width),
                        height: Math.round(finalRect.height),
                      })
                      if (!res.ok || typeof res.dataUrl !== 'string') {
                        setFailure(res.error ?? '截取区域失败')
                        return
                      }
                      setNoteText('')
                      setModalError('')
                      setRegionStrokes([])
                      setNoteModal({
                        kind: 'region',
                        dataUrl: res.dataUrl,
                        width: finalRect.width,
                        height: finalRect.height,
                        pageUrl: current,
                      })
                    } finally {
                      setBusyShot(false)
                    }
                  })()
                } else {
                  setDragRect(null)
                }
              }}
            >
              <div className="wxrp-regionHint">{tUi('holdLeftButtonAndDrag')}</div>
              {dragRect !== null && (
                <div
                  className="wxrp-regionBox"
                  style={{ left: dragRect.x, top: dragRect.y, width: dragRect.width, height: dragRect.height }}
                >
                  {dragRect.width > 0 && <span>{dragRect.width} × {dragRect.height}</span>}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {consoleOpen &&
        current.length > 0 &&
        !isFile &&
        (() => {
          const visibleLogs = filterConsoleLogs(consoleLogs, consoleFilter)
          const stats = summarizeConsoleLogs(visibleLogs)
          const canSend = visibleLogs.length > 0 || (includePicked && pickedItems.length > 0)
          return (
            <section className="wxrp-consolePanel" data-wexora-console="" aria-label="Console 日志">
              <div className="wxrp-consolePanel__head">
                <span className="wxrp-consolePanel__title">Console</span>
                <span className="wxrp-consolePanel__stats">
                  {tUi('consoleSummary', { errors: stats.errors, warnings: stats.warnings })}
                </span>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="wxrp-consoleMiniBtn"
                  data-active={consoleFilter === 'all' || undefined}
                  onClick={() => setConsoleFilter('all')}
                >
                  {tUi('consoleAllTab')}
                </button>
                <button
                  type="button"
                  className="wxrp-consoleMiniBtn"
                  data-active={consoleFilter === 'error' || undefined}
                  onClick={() => setConsoleFilter('error')}
                >
                  {tUi('consoleErrorTab')}
                </button>
                <button
                  type="button"
                  className="wxrp-consoleMiniBtn"
                  onClick={() => void clearConsoleLogs()}
                >
                  {tUi('consoleClear')}
                </button>
                <button
                  type="button"
                  className="wxrp-consoleMiniBtn"
                  aria-label={tUi('consoleCollapse')}
                  onClick={() => setConsoleOpen(false)}
                >
                  ×
                </button>
              </div>
              <div className="wxrp-consoleList">
                {visibleLogs.length === 0 ? (
                  <div className="wxrp-consoleEmpty">{tUi('consoleEmpty')}</div>
                ) : (
                  visibleLogs.map((entry) => (
                    <div key={entry.seq} className="wxrp-consoleRow" data-level={entry.level}>
                      <span className="wxrp-consoleRow__badge" data-level={entry.level}>
                        {entry.level === 'warn' ? 'WARN' : entry.level === 'exception' ? '异常' : entry.level === 'rejection' ? 'Promise' : 'ERROR'}
                      </span>
                      <span className="wxrp-consoleRow__time">{formatConsoleTime(entry.time)}</span>
                      <code className="wxrp-consoleRow__text">{entry.text}</code>
                      {entry.count > 1 && <span className="wxrp-consoleRow__count">×{entry.count}</span>}
                    </div>
                  ))
                )}
              </div>
              <div className="wxrp-consolePanel__foot">
                <input
                  type="text"
                  className="wxrp-consoleNoteInput"
                  value={consoleNote}
                  placeholder={tUi('consoleNotePlaceholder')}
                  onChange={(e) => setConsoleNote(e.target.value)}
                />
                {pickedItems.length > 0 && (
                  <label className="wxrp-consoleAttach">
                    <input
                      type="checkbox"
                      checked={includePicked}
                      onChange={(e) => setIncludePicked(e.target.checked)}
                    />
                    {tUi('consoleAttachElements', { count: pickedItems.length })}
                  </label>
                )}
                <button
                  type="button"
                  className="wxrp-browserGo"
                  disabled={!canSend || consoleBusy}
                  onClick={() => void sendConsoleToComposer('draft')}
                >
                  {tUi('fillIntoInput')}
                </button>
                <button
                  type="button"
                  className="wxrp-browserGo wxrp-annotPrimaryBtn"
                  disabled={!canSend || consoleBusy}
                  onClick={() => void sendConsoleToComposer('send')}
                >
                  {tUi('fillAndSend')}
                </button>
              </div>
            </section>
          )
        })()}

      {textModalOpen &&
        createPortal(
          <div className="wxrp-annotModalMask" onClick={() => !textModalBusy && setTextModalOpen(false)}>
            <div className="wxrp-annotModal" data-wexora-text-edit-modal="" onClick={(e) => e.stopPropagation()}>
              <div className="wxrp-annotModal__head">
                <strong>{tUi('textEditModalTitle')}（{textEdits.length}）</strong>
                <button
                  type="button"
                  className="wxrp-iconButton"
                  aria-label={tUi('closeAnnotationDialog')}
                  onClick={() => !textModalBusy && setTextModalOpen(false)}
                >
                  ×
                </button>
              </div>
              <div className="wxrp-annotModal__body">
                <div className="wxrp-textDiffList">
                  {textEdits.map((item, idx) => (
                    <div key={`${item.selector}-${idx}`} className="wxrp-textDiffCard">
                      <div className="wxrp-textDiffCard__head">
                        <span>{idx + 1}.</span>
                        <code title={item.selector}>{item.selector}</code>
                        <span>（{item.tag}）</span>
                      </div>
                      <div className="wxrp-textDiffLine">
                        <span className="wxrp-textDiffLabel">{tUi('textEditOriginalLabel')}</span>
                        <span className="wxrp-textDiffOld">{item.originalText}</span>
                      </div>
                      <div className="wxrp-textDiffLine">
                        <span className="wxrp-textDiffLabel">{tUi('textEditNewLabel')}</span>
                        <span className="wxrp-textDiffNew">{item.currentText}</span>
                      </div>
                    </div>
                  ))}
                </div>
                <textarea
                  rows={3}
                  className="wxrp-annotModal__input"
                  value={textModalNote}
                  placeholder={tUi('textEditNotePlaceholder')}
                  onChange={(e) => setTextModalNote(e.target.value)}
                />
                {textModalError.length > 0 && <div className="wxrp-annotModal__error">{textModalError}</div>}
              </div>
              <div className="wxrp-annotModal__foot">
                <button
                  type="button"
                  className="wxrp-browserGo"
                  disabled={textModalBusy || textEdits.length === 0}
                  onClick={() => {
                    revertAllTextEdits()
                    setTextModalOpen(false)
                  }}
                >
                  {tUi('textEditRestoreOriginal')}
                </button>
                <button type="button" className="wxrp-browserGo" disabled={textModalBusy} onClick={() => setTextModalOpen(false)}>
                  {tUi('cancel')}
                </button>
                <span style={{ flex: 1 }} />
                <button
                  type="button"
                  className="wxrp-browserGo"
                  disabled={textModalBusy || textEdits.length === 0}
                  onClick={() => void submitTextEditModal('draft')}
                >
                  {tUi('fillIntoInput')}
                </button>
                <button
                  type="button"
                  className="wxrp-browserGo wxrp-annotPrimaryBtn"
                  disabled={textModalBusy || textEdits.length === 0}
                  onClick={() => void submitTextEditModal('send')}
                >
                  {tUi('fillAndSend')}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {noteModal !== null &&
        createPortal(
          <div className="wxrp-annotModalMask" onClick={() => !modalBusy && setNoteModal(null)}>
            <div className="wxrp-annotModal" data-kind={noteModal.kind} onClick={(e) => e.stopPropagation()}>
              <div className="wxrp-annotModal__head">
                <strong>{noteModal.kind === 'elements' ? `元素批注（${noteModal.items.length} 个）` : tUi('screenshotAnnotation')}</strong>
                <button type="button" className="wxrp-iconButton" aria-label={tUi('closeAnnotationDialog')} onClick={() => !modalBusy && setNoteModal(null)}>
                  ×
                </button>
              </div>
              <div className="wxrp-annotModal__body">
                {noteModal.kind === 'elements' ? (
                  <div className="wxrp-annotModal__items">
                    {noteModal.items.map((item, idx) => (
                      <div key={`${item.selector}-${idx}`} className="wxrp-annotItem">
                        <span className="wxrp-annotItem__idx">{idx + 1}</span>
                        <div className="wxrp-annotItem__main">
                          <code title={item.selector}>{item.selector}</code>
                          {item.text.length > 0 && <p title={item.text}>{item.text.slice(0, 90)}</p>}
                        </div>
                        <span className="wxrp-annotItem__size">{item.rect.width}×{item.rect.height}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="wxrp-annotModal__shotWrap">
                    <RegionAnnotator dataUrl={noteModal.dataUrl} strokes={regionStrokes} onChange={setRegionStrokes} />
                  </div>
                )}
                <textarea
                  autoFocus
                  rows={4}
                  className="wxrp-annotModal__input"
                  value={noteText}
                  placeholder={tUi('describeTheDesiredChangeE')}
                  onChange={(e) => setNoteText(e.target.value)}
                />
                {modalError.length > 0 && <div className="wxrp-annotModal__error">{modalError}</div>}
              </div>
              <div className="wxrp-annotModal__foot">
                <button type="button" className="wxrp-browserGo" disabled={modalBusy} onClick={() => setNoteModal(null)}>
                  {tUi('cancel')}</button>
                <span style={{ flex: 1 }} />
                <button type="button" className="wxrp-browserGo" disabled={modalBusy} onClick={() => void submitNoteModal('draft')}>
                  {modalBusy ? tUi('processing') : tUi('fillIntoInput')}
                </button>
                <button type="button" className="wxrp-browserGo wxrp-annotPrimaryBtn" disabled={modalBusy} onClick={() => void submitNoteModal('send')}>
                  {tUi('fillAndSend')}</button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
}
