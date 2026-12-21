/**
 * 文件预览渲染器。
 *
 * 文本 / Markdown / 代码走 `workspaceFiles.read`（分页，累计到 eof）；
 * 图片 / PDF / HTML 走 `workspaceFiles.readBytes`（完整字节、Blob URL）；
 * Office（docx / xlsx / pptx）由 `OfficePreview` 在浏览器本地解析。
 */

import React, { useEffect, useState } from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { openExternally } from './store'
import { callPreviewRpc } from './rpc'
import { OfficePreview } from './OfficePreview'

async function callRpc<T>(method: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  return callPreviewRpc<T>(method, payload, signal)
}

interface FileStat {
  name: string
  path: string
  size: number
  mtime: string
  isDirectory: boolean
  mime: string
}

interface TextPage {
  path: string
  text: string
  size: number
  offset: number
  /** 下一包的起始字节偏移（按 UTF-8 字节计，不能用 text.length）。 */
  nextOffset: number
  eof: boolean
  mime: string
}

interface BytesResult {
  path: string
  base64: string
  size: number
  mime: string
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'])
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'css', 'scss', 'less', 'xml', 'csv', 'tsv', 'yml', 'yaml', 'toml', 'ini', 'log',
  'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sql', 'sh', 'bat', 'ps1',
])
const CODE_LANGUAGE: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'tsx', jsx: 'jsx',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp',
  cs: 'csharp', php: 'php', sql: 'sql', sh: 'bash', bat: 'batch', ps1: 'powershell',
  json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', csv: 'csv', tsv: 'tsv',
}

function extensionOf(path: string): string {
  const match = /\.([^./\\]+)$/.exec(path)
  return match === null ? '' : match[1].toLowerCase()
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

const CODE_LABELS = { copy: '复制', copied: '已复制' }

export interface FilePreviewProps {
  path: string
  sessionId?: string
}

export function FilePreview({ path, sessionId }: FilePreviewProps): React.JSX.Element {
  const [stat, setStat] = useState<FileStat | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setStat(null)
    setError(null)
    void callRpc<FileStat>('workspaceFiles.stat', { sessionId, path })
      .then((value) => {
        if (alive) setStat(value)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [path, sessionId])

  if (error !== null) {
    return <Message title="无法预览" detail={error} path={path} />
  }
  if (stat === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot size={28} />
        <div style={hintStyle}>正在读取文件…</div>
      </div>
    )
  }
  if (stat.isDirectory) {
    return <Message title="这是文件夹" detail={stat.path} path={path} />
  }

  const ext = extensionOf(stat.path)
  if (IMAGE_EXTENSIONS.has(ext)) return <ImagePreview path={path} sessionId={sessionId} stat={stat} />
  if (ext === 'pdf') return <PdfPreview path={path} sessionId={sessionId} stat={stat} />
  if (ext === 'html' || ext === 'htm') return <HtmlPreview path={path} sessionId={sessionId} stat={stat} />
  if (TEXT_EXTENSIONS.has(ext)) return <TextPreview path={path} sessionId={sessionId} stat={stat} />
  if (ext === 'doc' || ext === 'docx' || ext === 'ppt' || ext === 'pptx' || ext === 'xls' || ext === 'xlsx') {
    return <OfficePreview path={path} sessionId={sessionId} ext={ext} />
  }
  return <Message title="该格式暂不支持在线预览" detail={`${stat.name} · ${formatSize(stat.size)}`} path={path} />
}

function TextPreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    let cancelled = false
    const abort = new AbortController()
    const pages: string[] = []
    const load = async (): Promise<void> => {
      let offset = 0
      try {
        while (offset < Math.min(stat.size, 1024 * 1024)) {
          const page = await callRpc<TextPage>('workspaceFiles.read', { sessionId, path, offset, limit: 64 * 1024 }, abort.signal)
          pages.push(page.text)
          offset = page.nextOffset
          if (page.eof) break
        }
        if (!alive && !cancelled) return
        setText(pages.join(''))
        setLoading(false)
      } catch (err) {
        if (!alive || cancelled) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      }
    }
    void load()
    return () => {
      alive = false
      cancelled = true
      abort.abort()
    }
  }, [path, sessionId, stat.size])

  if (loading) {
    return (
      <div style={wrapStyle}>
        <P.StateDot size={28} />
        <div style={hintStyle}>文档渲染中…</div>
      </div>
    )
  }
  if (error !== null) {
    return <Message title="读取失败" detail={error} path={path} />
  }

  const ext = extensionOf(stat.path)
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') {
    return <div style={markdownStyle}><P.MarkdownText text={text} codeLabels={CODE_LABELS} /></div>
  }
  const lang = CODE_LANGUAGE[ext]
  if (lang !== undefined) {
    return <P.CodeBlock code={text} lang={lang} copyLabel={CODE_LABELS.copy} copiedLabel={CODE_LABELS.copied} />
  }
  return (
    <pre style={plainStyle}>
      {text}
    </pre>
  )
}

function ImagePreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    let objectUrl: string | null = null
    void callRpc<BytesResult>('workspaceFiles.readBytes', { sessionId, path })
      .then((value) => {
        if (!alive) return
        const binary = atob(value.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        const type = stat.mime || 'application/octet-stream'
        objectUrl = URL.createObjectURL(new Blob([bytes], { type }))
        setUrl(objectUrl)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [path, sessionId, stat.mime])

  if (error !== null) return <Message title="读取失败" detail={error} path={path} />
  if (url === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot size={28} />
        <div style={hintStyle}>正在读取图片…</div>
      </div>
    )
  }
  return (
    <div style={imageWrapStyle}>
      <img src={url} alt={stat.name} style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }} />
    </div>
  )
}

function PdfPreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    let objectUrl: string | null = null
    void callRpc<BytesResult>('workspaceFiles.readBytes', { sessionId, path })
      .then((value) => {
        if (!alive) return
        const binary = atob(value.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
        setUrl(objectUrl)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [path, sessionId])

  if (error !== null) return <Message title="读取失败" detail={error} path={path} />
  if (url === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot size={28} />
        <div style={hintStyle}>正在读取 PDF…</div>
      </div>
    )
  }
  return (
    <div style={embedWrapStyle}>
      <iframe title={stat.name} src={url} style={{ width: '100%', height: '100%', border: 'none', background: '#fff' }} />
    </div>
  )
}

function HtmlPreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    const pages: string[] = []
    const load = async (): Promise<void> => {
      let offset = 0
      try {
        while (offset < Math.min(stat.size, 1024 * 1024)) {
          const page = await callRpc<TextPage>('workspaceFiles.read', { sessionId, path, offset, limit: 64 * 1024 }, abort.signal)
          pages.push(page.text)
          offset = page.nextOffset
          if (page.eof) break
        }
        if (alive) setText(pages.join(''))
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      }
    }
    void load()
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId, stat.size])

  if (error !== null) return <Message title="读取失败" detail={error} path={path} />
  if (text === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot size={28} />
        <div style={hintStyle}>正在读取页面…</div>
      </div>
    )
  }
  return (
    <div style={embedWrapStyle}>
      <iframe title={stat.name} srcDoc={text} sandbox="allow-scripts" style={{ width: '100%', height: '100%', border: 'none', background: '#fff' }} />
    </div>
  )
}

function Message(props: { title: string; detail: string; path: string }): React.JSX.Element {
  return (
    <div style={wrapStyle}>
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--wx-label-primary)' }}>{props.title}</div>
      <div style={{ ...hintStyle, marginTop: 4 }}>{props.detail}</div>
      <button
        type="button"
        style={linkButtonStyle}
        onClick={() => void openExternally(props.path)}
      >
        在应用中打开
      </button>
    </div>
  )
}

const wrapStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  height: '100%',
  padding: 24,
  textAlign: 'center',
  color: 'var(--wx-label-secondary)',
}

const hintStyle: React.CSSProperties = {
  font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  color: 'var(--wx-label-tertiary)',
}

const markdownStyle: React.CSSProperties = {
  padding: '12px 16px',
  overflow: 'auto',
  height: '100%',
  boxSizing: 'border-box',
  font: '14px/22px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  color: 'var(--wx-label-primary)',
}

const plainStyle: React.CSSProperties = {
  margin: 0,
  padding: '12px 16px',
  height: '100%',
  overflow: 'auto',
  boxSizing: 'border-box',
  font: '12px/18px "SF Mono", "JetBrains Mono", Consolas, "PingFang SC", "Microsoft YaHei", monospace',
  color: 'var(--wx-label-primary)',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}

const imageWrapStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 12,
  overflow: 'hidden',
}

const embedWrapStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
}

const linkButtonStyle: React.CSSProperties = {
  marginTop: 8,
  padding: '6px 12px',
  borderRadius: 6,
  border: '1px solid var(--wx-border-l1)',
  background: 'var(--wx-bg-layer-1)',
  color: 'var(--wx-label-primary)',
  font: '13px/20px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  cursor: 'default',
}
