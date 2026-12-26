/**
 * 文件预览渲染器。
 *
 * 文本 / Markdown / 代码走 `workspaceFiles.read`（分页，累计到 eof）；
 * 图片 / PDF / HTML 走 `workspaceFiles.readBytes`（完整字节、Blob URL）；
 * Office（docx / xlsx / pptx）由 `OfficePreview` 在浏览器本地解析。
 *
 * 顶部有一条文件头（`PreviewHeader`）：类型图标 + 文件名 + 大小 / 修改时间 +
 * 「在应用中打开」/「复制路径」，让预览面板读起来像一个真正的文件查看器。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React, { useEffect, useState } from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { openExternally } from './store'
import { openDeliverablesTab } from './right-panel-store'
import { callPreviewRpc } from './rpc'
import { OfficePreview } from './OfficePreview'
import { SortableTable } from './table-tools'
import { KIND_LABELS, KindIcon, baseName, formatSize, kindOf } from './deliverable-meta'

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
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'opus'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'avi', 'mkv', 'm4v'])
const ARCHIVE_EXTENSIONS = new Set(['zip'])
const RTF_EXTENSIONS = new Set(['rtf'])
const DELIMITED_EXTENSIONS = new Set(['csv', 'tsv'])
const OFFICE_EXTENSIONS = new Set(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx'])
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'mdx', 'json', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'css', 'scss', 'less', 'xml', 'yml', 'yaml', 'toml', 'ini', 'log',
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

export interface FilePreviewProps {
  path: string
  sessionId?: string
}

export function FilePreview({ path, sessionId }: FilePreviewProps): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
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
    return <Message title={tUi('cannotPreview')} detail={error} path={path} />
  }
  if (stat === null) {
    return (
      <div className="wxpv" data-wexora-preview="">
        <div className="wxpv-header wxpv-header--skeleton">
          <span className="wxpv-headerIcon" aria-hidden="true">
            <P.StateDot state="ongoing" size={18} />
          </span>
          <span className="wxpv-headerText">
            <span className="wxpv-headerName">{baseName(path)}</span>
            <span className="wxpv-headerMeta">{tUi('loadingFile')}</span>
          </span>
        </div>
        <div className="wxpv-body">
          <div style={wrapStyle}>
            <P.StateDot state="ongoing" size={28} />
            <div style={hintStyle}>{tUi('loadingFile')}</div>
          </div>
        </div>
      </div>
    )
  }
  if (stat.isDirectory) {
    return <Message title={tUi('thisIsAFolder')} detail={stat.path} path={path} />
  }

  const ext = extensionOf(stat.path)
  const supported =
    IMAGE_EXTENSIONS.has(ext) ||
    ext === 'pdf' ||
    ext === 'html' ||
    ext === 'htm' ||
    TEXT_EXTENSIONS.has(ext) ||
    DELIMITED_EXTENSIONS.has(ext) ||
    OFFICE_EXTENSIONS.has(ext) ||
    AUDIO_EXTENSIONS.has(ext) ||
    VIDEO_EXTENSIONS.has(ext) ||
    ARCHIVE_EXTENSIONS.has(ext) ||
    RTF_EXTENSIONS.has(ext)
  return (
    <div className="wxpv" data-wexora-preview="">
      <PreviewHeader stat={stat} sessionId={sessionId} />
      <div className="wxpv-body">
        {IMAGE_EXTENSIONS.has(ext) && <ImagePreview path={path} sessionId={sessionId} stat={stat} />}
        {ext === 'pdf' && <PdfPreview path={path} sessionId={sessionId} stat={stat} />}
        {(ext === 'html' || ext === 'htm') && <HtmlPreview path={path} sessionId={sessionId} stat={stat} />}
        {DELIMITED_EXTENSIONS.has(ext) && <DelimitedPreview path={path} sessionId={sessionId} stat={stat} />}
        {RTF_EXTENSIONS.has(ext) && <RtfPreview path={path} sessionId={sessionId} stat={stat} />}
        {AUDIO_EXTENSIONS.has(ext) && <MediaPreview path={path} sessionId={sessionId} stat={stat} kind="audio" />}
        {VIDEO_EXTENSIONS.has(ext) && <MediaPreview path={path} sessionId={sessionId} stat={stat} kind="video" />}
        {ARCHIVE_EXTENSIONS.has(ext) && <ZipPreview path={path} sessionId={sessionId} />}
        {TEXT_EXTENSIONS.has(ext) && <TextPreview path={path} sessionId={sessionId} stat={stat} />}
        {OFFICE_EXTENSIONS.has(ext) && <OfficePreview path={path} sessionId={sessionId} ext={ext} />}
        {!supported && (
          <Message title={tUi('onlinePreviewIsNotSupported')} detail={`${stat.name} · ${formatSize(stat.size)}`} path={path} />
        )}
      </div>
    </div>
  )
}

/** 文件头：类型图标 + 文件名 + 大小 / 修改时间 + 操作。 */
function PreviewHeader({ stat, sessionId }: { stat: FileStat; sessionId?: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const kind = kindOf(stat.path)
  const [copied, setCopied] = useState(false)

  const copyPath = (): void => {
    void navigator.clipboard?.writeText(stat.path).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }

  return (
    <div className="wxpv-header">
      <span className="wxpv-headerIcon" aria-hidden="true">
        <KindIcon kind={kind} size={18} />
      </span>
      <span className="wxpv-headerText">
        <span className="wxpv-headerName" title={stat.path}>
          {stat.name}
        </span>
        <span className="wxpv-headerMeta">
          {tUi(KIND_LABELS[kind])}
          {stat.size > 0 && <span className="wxpv-headerSep">·</span>}
          {stat.size > 0 && formatSize(stat.size)}
          {stat.mtime !== '' && <span className="wxpv-headerSep">·</span>}
          {stat.mtime !== '' && <span>{formatMtime(stat.mtime)}</span>}
        </span>
      </span>
      <span className="wxpv-headerActions">
        <button
          type="button"
          className="wxpv-headerButton"
          title={tUi('backToDeliverables')}
          onClick={() => openDeliverablesTab(sessionId)}
        >
          {tUi('deliverables')}</button>
        <button type="button" className="wxpv-headerButton" title={tUi('copyPath')} onClick={copyPath}>
          {copied ? tUi('copied') : tUi('copyPath')}
        </button>
        <button
          type="button"
          className="wxpv-headerButton"
          title={tUi('openInApp')}
          onClick={() => void openExternally(stat.path)}
        >
          {tUi('openInApp')}</button>
      </span>
    </div>
  )
}

/** ISO 时间 → 「2026-12-21 14:30」。 */
function formatMtime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function TextPreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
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
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('renderingDocument')}</div>
      </div>
    )
  }
  if (error !== null) {
    return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  }

  const ext = extensionOf(stat.path)
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') {
    return <div style={markdownStyle}><P.MarkdownText text={text} codeLabels={{ copyLabel: tUi('copy'), copiedLabel: tUi('copied') }} /></div>
  }
  const lang = CODE_LANGUAGE[ext]
  if (lang !== undefined) {
    return <P.CodeBlock code={text} lang={lang} copyLabel={tUi('copy')} copiedLabel={tUi('copied')} />
  }
  return (
    <pre style={plainStyle}>
      {text}
    </pre>
  )
}

function ImagePreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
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

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (url === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingImage')}</div>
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
  const tUi = useT(WEXORA_PREVIEW_NS);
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

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (url === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingPdf')}</div>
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
  const tUi = useT(WEXORA_PREVIEW_NS);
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

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (text === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingPage')}</div>
      </div>
    )
  }
  return (
    <div style={embedWrapStyle}>
      <iframe title={stat.name} srcDoc={text} sandbox="allow-scripts" style={{ width: '100%', height: '100%', border: 'none', background: '#fff' }} />
    </div>
  )
}

/** 分页读取文本（最多 1MB），复用给 CSV / RTF 预览。 */
async function readText(
  path: string,
  sessionId: string | undefined,
  size: number,
  signal?: AbortSignal,
): Promise<string> {
  const pages: string[] = []
  let offset = 0
  while (offset < Math.min(size, 1024 * 1024)) {
    const page = await callRpc<TextPage>('workspaceFiles.read', { sessionId, path, offset, limit: 64 * 1024 }, signal)
    pages.push(page.text)
    offset = page.nextOffset
    if (page.eof) break
  }
  return pages.join('')
}

/** CSV / TSV 解析（支持引号包裹与转义）。 */
function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          quoted = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      quoted = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch !== '\r') {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/** RTF → 纯文本（去掉控制字 / 分组，保留正文）。 */
function rtfToText(rtf: string): string {
  return rtf
    .replace(/\\'([0-9a-fA-F]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\(par|line)\b/g, '\n')
    .replace(/\\u(-?\d+)\s?/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function DelimitedPreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const [rows, setRows] = useState<string[][] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    void readText(path, sessionId, stat.size, abort.signal)
      .then((text) => {
        if (alive) setRows(parseDelimited(text, extensionOf(stat.path) === 'tsv' ? '\t' : ','))
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId, stat.size, stat.path])

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (rows === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingSpreadsheet')}</div>
      </div>
    )
  }
  if (rows.length === 0) return <Message title={tUi('spreadsheetIsEmpty')} detail={stat.name} path={path} />

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0, overflow: 'hidden' }}>
      {/* P2-4：首行作 <th> 表头，支持排序 / 复制 / 导出 CSV / 2000 行分页（不再硬截断）。 */}
      <SortableTable
        rows={rows}
        headerFirst
        initialPageSize={2000}
        exportName={stat.name.replace(/\.(?:csv|tsv)$/i, '')}
      />
    </div>
  )
}

function RtfPreview({ path, sessionId, stat }: { path: string; sessionId?: string; stat: FileStat }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    void readText(path, sessionId, stat.size, abort.signal)
      .then((value) => {
        if (alive) setText(rtfToText(value))
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId, stat.size])

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (text === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingDocument')}</div>
      </div>
    )
  }
  return <pre style={plainStyle}>{text}</pre>
}

function MediaPreview({ path, sessionId, stat, kind }: { path: string; sessionId?: string; stat: FileStat; kind: 'audio' | 'video' }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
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
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: stat.mime || (kind === 'audio' ? 'audio/mpeg' : 'video/mp4') }))
        setUrl(objectUrl)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [path, sessionId, stat.mime, kind])

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (url === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingMedia')}</div>
      </div>
    )
  }
  return (
    <div style={mediaWrapStyle}>
      {kind === 'audio' ? (
        <audio src={url} controls style={{ width: '100%' }} />
      ) : (
        <video src={url} controls style={{ maxWidth: '100%', maxHeight: '100%' }} />
      )}
    </div>
  )
}

interface ZipEntry {
  name: string
  size: number
  dir: boolean
}

function ZipPreview({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const [entries, setEntries] = useState<ZipEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    void (async () => {
      try {
        const data = await callRpc<BytesResult>('workspaceFiles.readBytes', { sessionId, path }, abort.signal)
        const binary = atob(data.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        const JSZip = (await import('jszip')).default
        const zip = await JSZip.loadAsync(bytes)
        const list = Object.values(zip.files).map((file) => ({
          name: file.name,
          size: (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0,
          dir: file.dir,
        }))
        if (alive) setEntries(list)
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId])

  if (error !== null) return <Message title={tUi('failedToLoad')} detail={error} path={path} />
  if (entries === null) {
    return (
      <div style={wrapStyle}>
        <P.StateDot state="ongoing" size={28} />
        <div style={hintStyle}>{tUi('loadingArchive')}</div>
      </div>
    )
  }
  return (
    <div style={tableWrapStyle}>
      <ul style={zipListStyle}>
        {entries.map((entry) => (
          <li key={entry.name} style={zipItemStyle}>
            <span style={{ color: entry.dir ? 'var(--wx-label-secondary)' : 'var(--wx-label-primary)' }}>
              {entry.dir ? '📁' : '📄'} {entry.name}
            </span>
            {!entry.dir && entry.size > 0 && <span style={zipSizeStyle}>{formatSize(entry.size)}</span>}
          </li>
        ))}
      </ul>
    </div>
  )
}

function Message(props: { title: string; detail: string; path: string }): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  return (
    <div style={wrapStyle}>
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--wx-label-primary)' }}>{props.title}</div>
      <div style={{ ...hintStyle, marginTop: 4 }}>{props.detail}</div>
      <button
        type="button"
        style={linkButtonStyle}
        onClick={() => void openExternally(props.path)}
      >
        {tUi('openInApp')}</button>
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

const tableWrapStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflow: 'auto',
  background: '#fff',
}

const tableStyle: React.CSSProperties = {
  borderCollapse: 'collapse',
  font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  color: '#222',
}

const tableCellStyle: React.CSSProperties = {
  border: '1px solid #e1e5ee',
  padding: '3px 8px',
  whiteSpace: 'pre-wrap',
  minWidth: 40,
}

const tableMoreStyle: React.CSSProperties = {
  padding: 8,
  color: '#666',
  fontSize: 12,
}

const mediaWrapStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 24,
  overflow: 'hidden',
}

const zipListStyle: React.CSSProperties = {
  margin: 0,
  padding: 0,
  listStyle: 'none',
  display: 'flex',
  flexDirection: 'column',
}

const zipItemStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'baseline',
  gap: 10,
  padding: '6px 12px',
  borderBottom: '1px solid #eef1f6',
  font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  overflowWrap: 'anywhere',
}

const zipSizeStyle: React.CSSProperties = {
  marginLeft: 'auto',
  flex: 'none',
  color: '#888',
  fontVariantNumeric: 'tabular-nums',
}
