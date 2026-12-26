/**
 * 代码块增强与富媒体预览卡（P2-1 / P2-2 / P2-5）。
 *
 * - `WexoraCodeBlock`：复用官方 `P.CodeBlock` 的 Shiki 高亮主体，外层提供行号、
 *   `{1,3-5}` 行高亮、横滚/折行切换、`diff` 红绿行、复制纯文本 / Markdown、
 *   HTML/SVG 右栏沙箱预览、shell 命令填入右栏终端待确认、保存为工作区文件；
 * - `RichMediaCard`：`mermaid`（动态 import，`securityLevel: 'strict'`）、
 *   `svg`（无脚本沙箱 iframe srcDoc）与 `echarts`（动态 import，严格 JSON 解析）
 *   的「预览 / 代码」切换与导出；
 * - `BlockedImageCard`：私网 / localhost 图片默认拦截，用户点击确认后才加载。
 */
import { translate , useT } from '../i18n-bridge'
import { WEXORA_CHAT_NS } from './locales'
import React from 'react'
import { createPortal } from 'react-dom'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callRpc } from './rpc-bridge'
import { parseCodeInfo } from './markdown-utils'
import { buildSandboxedHtmlDoc, parseEChartsOption, sanitizeSvgMarkup } from './rich-media-utils'
import { openHtmlPreviewTab } from '@/features/preview/right-panel-store'
import { prefillTerminal } from '@/features/preview/terminal-prefill'
import { downloadTextFile, writeTextToClipboard } from '@/features/preview/table-tools'

const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'cmd', 'bat', 'powershell', 'ps1', 'pwsh', 'shell-session'])
const HTML_LANGS = new Set(['html', 'htm'])

let mermaidSeq = 0

function isDarkTheme(): boolean {
  return typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')
}

/** 订阅官方 body[data-ds-dark-theme] 切换，让 Mermaid 等预览随明暗主题实时换色。 */
function useIsDarkTheme(): boolean {
  const [dark, setDark] = React.useState(isDarkTheme)
  React.useEffect(() => {
    if (typeof MutationObserver === 'undefined') return undefined
    const sync = (): void => setDark(isDarkTheme())
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class'] })
    sync()
    return () => observer.disconnect()
  }, [])
  return dark
}

export function WexoraCodeBlock(props: {
  code: string
  info?: string
  streaming?: boolean
  sessionId?: string
  cwd?: string
  openFile?: (path: string) => unknown
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { code, info = '', sessionId, cwd, openFile } = props
  const parsed = React.useMemo(() => parseCodeInfo(info), [info])
  const lang = parsed.lang || 'text'
  const trimmed = code.endsWith('\n') ? code.slice(0, -1) : code
  const lineCount = trimmed.length === 0 ? 0 : trimmed.split('\n').length

  const [showNumbers, setShowNumbers] = React.useState(false)
  const [wrap, setWrap] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [saveOpen, setSaveOpen] = React.useState(false)
  const [savePath, setSavePath] = React.useState(() => `snippet.${extForLang(lang)}`)
  const [saving, setSaving] = React.useState(false)
  const surfaceRef = React.useRef<HTMLDivElement | null>(null)
  const timerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const isDiff = lang === 'diff' || lang === 'patch'
  const isHtml = HTML_LANGS.has(lang)
  const isSvg = lang === 'svg'
  const isShell = SHELL_LANGS.has(lang)
  const hlKey = parsed.highlightLines.join(',')

  // 在官方 Shiki 渲染出的 .line 元素上打行高亮标记（不改动 React 节点结构，仅加 data 属性）。
  React.useLayoutEffect(() => {
    const root = surfaceRef.current
    if (root === null || parsed.highlightLines.length === 0) return
    const lines = root.querySelectorAll('.shiki code > .line, pre code > span.line')
    const wanted = new Set(parsed.highlightLines)
    lines.forEach((el, index) => {
      if (wanted.has(index + 1)) el.setAttribute('data-wx-hl', '')
      else el.removeAttribute('data-wx-hl')
    })
  }, [hlKey, code, lang, parsed.highlightLines])

  const flash = (text: string): void => {
    setNotice(text)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setNotice(''), 2000)
  }

  const stop = (e: React.SyntheticEvent): void => e.stopPropagation()

  const copyText = async (kind: 'plain' | 'markdown'): Promise<void> => {
    const text = kind === 'plain' ? P.extractMarkdownPlainText(trimmed) : `\`\`\`${lang === 'text' ? '' : lang}\n${trimmed}\n\`\`\``
    const ok = await writeTextToClipboard(text)
    flash(ok ? (kind === 'plain' ? '已复制代码' : '已复制 Markdown 代码块') : '复制失败')
  }

  const previewInPanel = (): void => {
    const html = isSvg ? `<!doctype html><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#fff">${trimmed}</body>` : trimmed
    openHtmlPreviewTab(html, isSvg ? 'SVG 预览' : 'HTML 预览', sessionId)
  }

  const runInTerminal = (): void => {
    prefillTerminal(trimmed, sessionId)
    flash(translate(WEXORA_CHAT_NS, 'insertedIntoRightPanelTerminal'))
  }

  const saveToWorkspace = async (): Promise<void> => {
    if (sessionId === undefined || sessionId.length === 0) {
      flash(translate(WEXORA_CHAT_NS, 'missingSessionInfoCannotWrite'))
      return
    }
    setSaving(true)
    try {
      const result = (await callRpc('workspaceFiles.write', {
        sessionId,
        path: savePath.trim() || `snippet.${extForLang(lang)}`,
        content: code,
      })) as { path?: string } | undefined
      setSaveOpen(false)
      flash(translate(WEXORA_CHAT_NS, 'savedToWorkspace'))
      if (result?.path !== undefined && openFile !== undefined) {
        void openFile(result.path)
      }
    } catch (error) {
      flash(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="wx-codecard"
      onClick={stop}
      data-wrap={wrap || undefined}
      data-linenumbers={showNumbers || undefined}
    >
      <div className="wx-codecard-bar">
        <span className="wx-codecard-lang">{lang}</span>
        <span className="wx-codecard-lines">{lineCount} {tUi('lines')}</span>
        <span className="wx-codecard-spacer" />
        {notice.length > 0 && <span className="wx-codecard-notice">{notice}</span>}
        <button type="button" className="wx-codecard-btn" data-active={showNumbers || undefined} onClick={() => setShowNumbers((v) => !v)}>
          {tUi('lineNumbers')}</button>
        <button type="button" className="wx-codecard-btn" data-active={wrap || undefined} onClick={() => setWrap((v) => !v)}>
          {tUi('wrapLines')}</button>
        <button type="button" className="wx-codecard-btn" onClick={() => void copyText('plain')}>
          {tUi('copyCode')}</button>
        <button type="button" className="wx-codecard-btn" onClick={() => void copyText('markdown')}>
          {tUi('copyMarkdown')}</button>
        {(isHtml || isSvg) && (
          <button type="button" className="wx-codecard-btn" onClick={previewInPanel}>
            {tUi('previewInRightPanel')}</button>
        )}
        {isShell && (
          <button type="button" className="wx-codecard-btn" onClick={runInTerminal} title={tUi('fillIntoRightPanelTerminal')}>
            {tUi('sendToTerminal')}</button>
        )}
        <button
          type="button"
          className="wx-codecard-btn"
          onClick={() => setSaveOpen((v) => !v)}
          title={tUi('saveToCurrentSessionWorkspace')}
        >
          {tUi('saveFile')}</button>
      </div>

      {saveOpen && (
        <div className="wx-codecard-save">
          <input
            value={savePath}
            onChange={(e) => setSavePath(e.target.value)}
            placeholder={tUi('workspaceRelativePathEG2')}
            aria-label={tUi('fileSavePath')}
          />
          <button type="button" className="wx-codecard-btn" disabled={saving} onClick={() => void saveToWorkspace()}>
            {saving ? tUi('saving') : tUi('confirmWrite')}
          </button>
          {cwd !== undefined && cwd.length > 0 && <span className="wx-codecard-cwd">{cwd}</span>}
        </div>
      )}

      <div className="wx-code-surface" ref={surfaceRef} data-linenumbers={showNumbers || undefined} data-wrap={wrap || undefined}>
        {isDiff ? (
          <pre className="wx-diff-pre">
            {trimmed.split('\n').map((line, idx) => {
              const sign = line.startsWith('+') && !line.startsWith('+++') ? '+' : line.startsWith('-') && !line.startsWith('---') ? '-' : ''
              return (
                <div key={idx} className="wx-diff-codeline" data-sign={sign || undefined}>
                  <span className="wx-diff-lineno">{idx + 1}</span>
                  <span className="wx-diff-text">{line || ' '}</span>
                </div>
              )
            })}
          </pre>
        ) : (
          <P.CodeBlock code={code} lang={lang} />
        )}
      </div>
    </div>
  )
}

function extForLang(lang: string): string {
  const map: Record<string, string> = {
    typescript: 'ts', ts: 'ts', tsx: 'tsx', javascript: 'js', js: 'js', jsx: 'jsx',
    python: 'py', py: 'py', rust: 'rs', rs: 'rs', go: 'go', java: 'java',
    shell: 'sh', sh: 'sh', bash: 'sh', powershell: 'ps1', cmd: 'bat',
    html: 'html', css: 'css', json: 'json', yaml: 'yml', yml: 'yml', sql: 'sql', md: 'md',
  }
  return map[lang] ?? 'txt'
}

/* ------------------------------------------------------------------ *
 * 富媒体预览卡（mermaid / svg / echarts）
 * ------------------------------------------------------------------ */

function sanitizeSvg(svg: string): string {
  return sanitizeSvgMarkup(svg)
}

async function downloadSvgAsPng(svg: string, fileName: string): Promise<void> {
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('SVG 转图片失败'))
      img.src = url
    })
    const width = Math.max(320, img.naturalWidth || 800)
    const height = Math.max(200, img.naturalHeight || 600)
    const canvas = document.createElement('canvas')
    canvas.width = width * 2
    canvas.height = height * 2
    const ctx = canvas.getContext('2d')
    if (ctx === null) throw new Error('浏览器不支持 Canvas 导出')
    ctx.scale(2, 2)
    ctx.fillStyle = isDarkTheme() ? '#1f2024' : '#ffffff'
    ctx.fillRect(0, 0, width, height)
    ctx.drawImage(img, 0, 0, width, height)
    const a = document.createElement('a')
    a.href = canvas.toDataURL('image/png')
    a.download = fileName
    a.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function RichMediaCard(props: {
  kind: 'mermaid' | 'svg' | 'echarts'
  code: string
  sessionId?: string
  streaming?: boolean
}): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const { kind, code, sessionId, streaming } = props
  const [mode, setMode] = React.useState<'preview' | 'code'>('preview')
  const [svgHtml, setSvgHtml] = React.useState('')
  const [error, setError] = React.useState('')
  const [rendering, setRendering] = React.useState(false)
  const chartHostRef = React.useRef<HTMLDivElement | null>(null)
  const chartRef = React.useRef<{ resize: () => void; dispose: () => void; setOption: (o: unknown, notMerge?: boolean) => void; getDataURL: (opts?: Record<string, unknown>) => string } | null>(null)
  const [exportError, setExportError] = React.useState('')
  const [echartsWarnings, setEchartsWarnings] = React.useState<string[]>([])
  const [zoom, setZoom] = React.useState(1)
  const [modalOpen, setModalOpen] = React.useState(false)
  const darkTheme = useIsDarkTheme()

  React.useEffect(() => {
    if (!modalOpen) return undefined
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setModalOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [modalOpen])

  // Mermaid / SVG 预览渲染（防抖 450ms，失败保留上一帧成功 SVG）。
  React.useEffect(() => {
    if (mode !== 'preview') return undefined
    if (kind === 'svg') {
      setSvgHtml(sanitizeSvg(code.trim()))
      setError(code.includes('<svg') || code.trim().startsWith('<') ? '' : '未识别到有效 SVG 内容')
      return undefined
    }
    if (kind !== 'mermaid') return undefined
    if (code.trim().length === 0) return undefined
    let alive = true
    setRendering(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mod = await import('mermaid')
          const mermaid = mod.default
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: darkTheme ? 'dark' : 'default',
            suppressErrorRendering: true,
            flowchart: { htmlLabels: false },
          } as Record<string, unknown>)
          const id = `wx-mmd-${++mermaidSeq}`
          const result = await mermaid.render(id, code.trim())
          if (!alive) return
          setSvgHtml(sanitizeSvg(result.svg))
          setError('')
          setRendering(false)
        } catch (err) {
          if (!alive) return
          // 流式未写完或语法草稿阶段常见：保留上一帧成功图，只在无图时展示错误提示。
          setError(err instanceof Error ? err.message.split('\n')[0]?.slice(0, 200) ?? '图表语法错误' : String(err))
          setRendering(false)
          document.getElementById(`d${`wx-mmd-${mermaidSeq}`}`)?.remove()
        }
      })()
    }, streaming ? 900 : 450)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [kind, code, mode, streaming, darkTheme])

  // ECharts 实例挂载与 option 更新（纯数据解析，不执行配置里的 JS 函数；随明暗主题换肤）。
  React.useEffect(() => {
    if (kind !== 'echarts' || mode !== 'preview') return undefined
    const host = chartHostRef.current
    if (host === null) return undefined
    let cancelled = false
    let option: Record<string, unknown>
    let warnings: string[] = []
    try {
      const parsed = parseEChartsOption(code)
      option = { backgroundColor: 'transparent', ...parsed.option }
      warnings = parsed.warnings
      setEchartsWarnings(warnings)
    } catch (err) {
      setEchartsWarnings([])
      setError(err instanceof Error ? `ECharts 配置解析失败：${err.message}` : String(err))
      return undefined
    }
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const echarts = await import('echarts')
          if (cancelled) return
          if (chartRef.current === null) {
            const instance = echarts.init(host, darkTheme ? 'dark' : undefined)
            chartRef.current = instance as unknown as NonNullable<typeof chartRef.current>
          }
          chartRef.current.setOption(option, true)
          setError('')
        } catch (err) {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err))
        }
      })()
    }, 300)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => chartRef.current?.resize()) : null
    observer?.observe(host)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      observer?.disconnect()
      if (chartRef.current !== null) {
        chartRef.current.dispose()
        chartRef.current = null
      }
    }
  }, [kind, code, mode, darkTheme])

  const exportMermaidSvg = (): void => {
    let svg = svgHtml
    if (!/^<svg\b[^>]*\bxmlns=/.test(svg)) svg = svg.replace(/^<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"')
    downloadTextFile('diagram.svg', svg, 'image/svg+xml')
  }

  const exportPng = async (): Promise<void> => {
    setExportError('')
    try {
      if (kind === 'echarts' && chartRef.current !== null) {
        const url = chartRef.current.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: isDarkTheme() ? '#1f2024' : '#ffffff' })
        const a = document.createElement('a')
        a.href = url
        a.download = 'chart.png'
        a.click()
        return
      }
      if (svgHtml.length > 0) await downloadSvgAsPng(svgHtml, 'diagram.png')
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err))
    }
  }

  const openInPanel = (): void => {
    let html = ''
    if (kind === 'svg' || kind === 'mermaid') {
      if (svgHtml.length === 0) return
      html = buildSandboxedHtmlDoc(`<div style="padding:16px;background:#fff">${svgHtml}</div>`)
    } else if (kind === 'echarts') {
      // 右栏 ECharts 独立 HTML 沙箱走 CDN 外网脚本不安全（离线环境/隐私），仅内联预览导出 PNG。
      return
    }
    openHtmlPreviewTab(html, `${kind.toUpperCase()} 预览`, sessionId)
  }

  const title = kind === 'mermaid' ? translate(WEXORA_CHAT_NS, 'mermaidDiagram') : kind === 'echarts' ? translate(WEXORA_CHAT_NS, 'echartsChart') : translate(WEXORA_CHAT_NS, 'svgVectorImage')

  return (
    <>
      <div className="wx-richcard" data-kind={kind}>
        <div className="wx-richcard-bar">
          <span className="wx-richcard-title">{title}</span>
          <span className="wx-richcard-tabs">
            <button type="button" data-active={mode === 'preview' || undefined} onClick={() => setMode('preview')}>
              {tUi('preview')}</button>
            <button type="button" data-active={mode === 'code' || undefined} onClick={() => setMode('code')}>
              {tUi('code')}</button>
          </span>
          <span className="wx-codecard-spacer" />
          {(exportError.length > 0 || (mode === 'preview' && error.length > 0 && svgHtml.length > 0)) && (
            <span className="wx-richcard-warn" title={exportError || error}>
              {exportError || tUi('syntaxIncompleteKeepingLastValid')}
            </span>
          )}
          {mode === 'preview' && kind !== 'echarts' && svgHtml.length > 0 && (
            <>
              {kind === 'mermaid' && (
                <button type="button" className="wx-codecard-btn" onClick={() => { setZoom(1); setModalOpen(true) }}>
                  {tUi('zoomIn')}</button>
              )}
              <button type="button" className="wx-codecard-btn" onClick={exportMermaidSvg}>
                {tUi('exportSvg')}</button>
              <button type="button" className="wx-codecard-btn" onClick={() => void exportPng()}>
                {tUi('exportPng')}</button>
              <button type="button" className="wx-codecard-btn" onClick={openInPanel}>
                {tUi('openInRightPanel2')}</button>
            </>
          )}
          {mode === 'preview' && kind === 'echarts' && error.length === 0 && (
            <button type="button" className="wx-codecard-btn" onClick={() => void exportPng()}>
              {tUi('exportPng')}</button>
          )}
        </div>

        {mode === 'code' ? (
          <div className="wx-richcard-codewrap">
            <P.CodeBlock code={code} lang={kind === 'mermaid' ? 'text' : kind === 'svg' ? 'xml' : 'json'} />
          </div>
        ) : (
          <div className="wx-richcard-body">
            {kind === 'echarts' && error.length > 0 && (
              <div className="wx-richcard-error">{error}<button type="button" className="wx-codecard-btn" onClick={() => setMode('code')}>{tUi('viewCode')}</button></div>
            )}
            <div ref={chartHostRef} className="wx-echarts-host" style={{ display: kind === 'echarts' && error.length === 0 ? 'block' : 'none' }} />
            {kind === 'echarts' && error.length === 0 && echartsWarnings.length > 0 && (
              <div className="wx-richcard-note" title={echartsWarnings.join('\n')}>{echartsWarnings[0]}</div>
            )}
            {kind !== 'echarts' && svgHtml.length === 0 && (
              <div className="wx-richcard-placeholder">
                {error.length > 0 ? (
                  <>
                    <div className="wx-richcard-error-text">{tUi('previewUnavailable')}{error}</div>
                    <div className="wx-richcard-hint">{tUi('switchToCodeViewTo')}</div>
                  </>
                ) : rendering ? tUi('renderingDiagram') : tUi('waitingForContent')}
              </div>
            )}
            {kind !== 'echarts' && svgHtml.length > 0 && (
              kind === 'svg' ? (
                <iframe
                  title={tUi('svgPreview')}
                  className="wx-svg-frame"
                  sandbox=""
                  srcDoc={buildSandboxedHtmlDoc(`<body style="margin:0;padding:12px;display:flex;align-items:center;justify-content:center;min-height:calc(100vh - 24px);background:transparent;box-sizing:border-box">${svgHtml}</body>`)}
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="wx-mermaid-stage" onClick={() => { setZoom(1); setModalOpen(true) }} title={tUi('clickToEnlarge')} dangerouslySetInnerHTML={{ __html: svgHtml }} />
              )
            )}
          </div>
        )}
      </div>

      {modalOpen && typeof document !== 'undefined' &&
        createPortal(
          <div className="wx-mmd-modal" role="dialog" aria-modal="true" aria-label={tUi('mermaidLargePreview')} onClick={() => setModalOpen(false)}>
            <div className="wx-mmd-modal__panel" onClick={(e) => e.stopPropagation()}>
              <div className="wx-mmd-modal__bar">
                <span className="wx-richcard-title">{tUi('mermaidLargePreview')}</span>
                <span className="wx-codecard-spacer" />
                <button type="button" className="wx-codecard-btn" onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.25).toFixed(2)))}>
                  −
                </button>
                <button type="button" className="wx-codecard-btn" onClick={() => setZoom(1)} title={tUi('resetTo100')}>
                  {Math.round(zoom * 100)}%
                </button>
                <button type="button" className="wx-codecard-btn" onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}>
                  ＋
                </button>
                <button type="button" className="wx-codecard-btn" onClick={exportMermaidSvg}>
                  {tUi('exportSvg')}</button>
                <button type="button" className="wx-codecard-btn" onClick={() => setModalOpen(false)}>
                  {tUi('closeEsc')}</button>
              </div>
              <div className="wx-mmd-modal__scroll">
                <div className="wx-mmd-modal__canvas" style={{ width: `${Math.round(zoom * 100)}%` }} dangerouslySetInnerHTML={{ __html: svgHtml }} />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}

/** 被拦截的私网 / 本地图片卡：默认不发请求，用户点击确认后才加载。 */
export function BlockedImageCard({ url }: { url: string }): React.JSX.Element {
  const tUi = useT(WEXORA_CHAT_NS);
  const [allowed, setAllowed] = React.useState(false)
  let hostLabel = url
  try {
    hostLabel = new URL(url).hostname
  } catch {
    /* 保留原始字符串 */
  }
  return (
    <div className="wx-blocked-img" onClick={(e) => e.stopPropagation()}>
      <div className="wx-blocked-img__info">
        <strong>{tUi('blockedIntranetLocalImage')}</strong>{tUi('preventsPromptDrivenProbingOf')}<code>{hostLabel}</code>
      </div>
      {!allowed ? (
        <div className="wx-blocked-img__actions">
          <button type="button" className="wx-codecard-btn" onClick={() => setAllowed(true)}>
            {tUi('loadThisImage')}</button>
          <button
            type="button"
            className="wx-codecard-btn"
            onClick={() => void writeTextToClipboard(url)}
          >
            {tUi('copyLink')}</button>
        </div>
      ) : (
        <img src={url} alt={tUi('confirmedExternalImage')} className="wx-blocked-img__preview" referrerPolicy="no-referrer" />
      )}
    </div>
  )
}
