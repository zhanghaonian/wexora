/**
 * 交付物文件卡片（对齐 Ant Design X 的 FileCard）。
 *
 * 形态：268px 宽的浅灰卡片，左侧 36px 类型图标（按扩展名着色），右侧
 * 「文件名（主名省略、扩展名不省略）+ 大小 / 类型」两行；整卡可点，
 * 图片类型用缩略图替代图标。悬停时浮一层「点击预览」遮罩。
 *
 * 对话尾的交付物行、回合内的工具卡片、右侧交付物列表共用这一张卡，
 * 避免三处各画一套。
 */

import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React, { useEffect, useState } from 'react'
import { baseName, extensionOf, formatSize, kindOf , DeliverableKind } from './deliverable-meta'
import { callPreviewRpc } from './rpc'
import './file-card.css'

type FileTone =
  | 'word'
  | 'excel'
  | 'ppt'
  | 'pdf'
  | 'image'
  | 'markdown'
  | 'code'
  | 'zip'
  | 'video'
  | 'audio'
  | 'text'
  | 'other'

interface ToneSpec {
  color: string
  label: string
  kind: DeliverableKind
}

const TONES: Record<FileTone, ToneSpec> = {
  word: { color: '#1677ff', label: 'W', kind: 'document' },
  excel: { color: '#22b35e', label: 'X', kind: 'sheet' },
  ppt: { color: '#ff6e31', label: 'P', kind: 'slides' },
  pdf: { color: '#ff4d4f', label: 'PDF', kind: 'pdf' },
  image: { color: '#8c8c8c', label: '', kind: 'image' },
  markdown: { color: '#1677ff', label: 'MD', kind: 'document' },
  code: { color: '#fab714', label: '{}', kind: 'code' },
  zip: { color: '#fab714', label: 'ZIP', kind: 'other' },
  video: { color: '#ff4d4f', label: '', kind: 'other' },
  audio: { color: '#ff6e31', label: '', kind: 'other' },
  text: { color: '#8c8c8c', label: 'TXT', kind: 'document' },
  other: { color: '#8c8c8c', label: 'FILE', kind: 'other' },
}

const EXT_TONE: Record<string, FileTone> = {
  doc: 'word',
  docx: 'word',
  rtf: 'word',
  odt: 'word',
  xls: 'excel',
  xlsx: 'excel',
  csv: 'excel',
  tsv: 'excel',
  ods: 'excel',
  ppt: 'ppt',
  pptx: 'ppt',
  odp: 'ppt',
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  bmp: 'image',
  svg: 'image',
  ico: 'image',
  avif: 'image',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  js: 'code',
  mjs: 'code',
  cjs: 'code',
  ts: 'code',
  tsx: 'code',
  jsx: 'code',
  json: 'code',
  css: 'code',
  scss: 'code',
  less: 'code',
  html: 'code',
  htm: 'code',
  xml: 'code',
  py: 'code',
  rb: 'code',
  go: 'code',
  rs: 'code',
  java: 'code',
  c: 'code',
  h: 'code',
  cpp: 'code',
  hpp: 'code',
  cs: 'code',
  php: 'code',
  sql: 'code',
  sh: 'code',
  bat: 'code',
  ps1: 'code',
  yml: 'code',
  yaml: 'code',
  toml: 'code',
  ini: 'code',
  vue: 'code',
  svelte: 'code',
  zip: 'zip',
  rar: 'zip',
  '7z': 'zip',
  tar: 'zip',
  gz: 'zip',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
  avi: 'video',
  mkv: 'video',
  mp3: 'audio',
  wav: 'audio',
  flac: 'audio',
  aac: 'audio',
  ogg: 'audio',
  m4a: 'audio',
  txt: 'text',
  log: 'text',
}

export function toneOf(path: string): FileTone {
  return EXT_TONE[extensionOf(path)] ?? 'other'
}

/** 类型图标：文档轮廓 + 类型字母 / 媒体符号，颜色按扩展名。 */
export function FileTypeIcon({ path, size = 36 }: { path: string; size?: number }): React.JSX.Element {
  const tone = TONES[toneOf(path)]
  const label = tone.label
  const fontSize = label.length > 3 ? 7 : label.length > 1 ? 9 : 10
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className="wx-file-card__glyph"
    >
      <path d="M7 2.5h11.5L25 9v20.5H7z" fill={tone.color} opacity=".16" />
      <path d="M18.5 2.5V9H25" stroke={tone.color} strokeWidth="1.3" strokeLinejoin="round" opacity=".8" />
      {tone.kind === 'image' && (
        <>
          <rect x="10.5" y="13" width="11" height="9" rx="1.4" stroke={tone.color} strokeWidth="1.3" />
          <circle cx="13.6" cy="16" r="1.1" fill={tone.color} />
          <path d="M11.5 20.2l2.8-2.6 2.1 1.9 2-1.8 2.1 2" stroke={tone.color} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {tone.kind === 'other' && toneOf(path) === 'video' && (
        <path d="M13.4 14.2l6.2 3.8-6.2 3.8z" fill={tone.color} />
      )}
      {tone.kind === 'other' && toneOf(path) === 'audio' && (
        <>
          <path d="M14 20.5V14l6-1.4v6.2" stroke={tone.color} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="12.6" cy="20.6" r="1.5" fill={tone.color} />
          <circle cx="18.6" cy="19.2" r="1.5" fill={tone.color} />
        </>
      )}
      {label !== '' && (
        <text
          x="16"
          y="23.2"
          textAnchor="middle"
          fontSize={fontSize}
          fontWeight="700"
          fill={tone.color}
          fontFamily="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', sans-serif"
        >
          {label}
        </text>
      )}
    </svg>
  )
}

export interface FileCardProps {
  path: string
  /** 覆盖显示名（默认取路径末段）。 */
  name?: string
  /** 文件大小（字节）；缺省时显示类型标签。 */
  size?: number
  /** 点击卡片主体（预览）。 */
  onClick?: () => void
  /** 右侧「在应用中打开」按钮。 */
  onOpenExternal?: () => void
  /** 图片缩略图（有则替代类型图标）。 */
  thumbnail?: React.ReactNode
  /** @deprecated 卡片不再显示悬停遮罩，保留字段仅为兼容旧调用。 */
  hint?: string
  /** 覆盖描述行（默认显示大小 / 类型）。 */
  description?: string
  /** 紧凑形态（工具卡片用）：高度更小、字号更小。 */
  compact?: boolean
  /** 加载 / 错误态。 */
  loading?: boolean
  error?: boolean
  title?: string
}

export function FileCard(props: FileCardProps): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const { path, name, size, onClick, onOpenExternal, thumbnail, description, compact, loading, error, title } = props
  const displayName = name ?? baseName(path)
  const dot = displayName.lastIndexOf('.')
  const prefix = dot > 0 ? displayName.slice(0, dot) : displayName
  const suffix = dot > 0 ? displayName.slice(dot) : ''
  const tone = TONES[toneOf(displayName)]
  const desc = description ?? (size !== undefined && size > 0 ? formatSize(size) : tUi(KIND_TEXT[tone.kind]))
  const state = error ? 'error' : loading ? 'loading' : 'idle'
  const icon = loading ? (
    <span className="wx-file-card__spinner" aria-hidden="true" />
  ) : error ? (
    <svg width={compact ? 20 : 28} height={compact ? 20 : 28} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 3.5 21 19.5H3z" stroke="var(--dsw-alias-state-error-primary)" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M12 9.5v4.2M12 16.6v.2" stroke="var(--dsw-alias-state-error-primary)" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ) : (
    thumbnail ?? <FileTypeIcon path={displayName} size={compact ? 24 : 36} />
  )

  return (
    <div className="wx-file-card" data-kind={tone.kind} data-tone={toneOf(displayName)} data-compact={compact || undefined} data-state={state} title={title ?? path}>
      <button type="button" className="wx-file-card__main" onClick={onClick} disabled={onClick === undefined}>
        <span className="wx-file-card__icon" aria-hidden="true">
          {icon}
        </span>
        <span className="wx-file-card__body">
          <span className="wx-file-card__name">
            <span className="wx-file-card__prefix">{prefix}</span>
            <span className="wx-file-card__suffix">{suffix}</span>
          </span>
          <span className="wx-file-card__desc">
            {state === 'loading' ? tUi('reading') : desc}
          </span>
        </span>
      </button>
      {onOpenExternal !== undefined && (
        <button
          type="button"
          className="wx-file-card__open"
          title={tUi('openInApp')}
          aria-label={tUi('openInApp')}
          onClick={onOpenExternal}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4.5 2.5H2.5v7h7V7.5" />
            <path d="M7 2.5h2.5V5" />
            <path d="M9.2 2.8L5.4 6.6" />
          </svg>
        </button>
      )}
    </div>
  )
}

const KIND_TEXT: Record<DeliverableKind, string> = {
  image: 'image',
  document: 'document',
  code: 'code',
  sheet: 'spreadsheet',
  slides: 'slides',
  pdf: 'PDF',
  other: 'file',
}

/** 一组交付物卡片：横向换行，宽度自适应。 */
export function FileCardList(props: {
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return <div className={`wx-file-card-list${props.className === undefined ? '' : ` ${props.className}`}`}>{props.children}</div>
}

/**
 * 交付物卡片 + 自动读取大小 / 图片缩略图。
 *
 * 大小走 `workspaceFiles.stat`，图片缩略图走 `workspaceFiles.readBytes`
 * （失败时回退到类型图标）。三处交付物渲染共用，避免各写一遍。
 */
export function DeliverableFileCard(props: {
  path: string
  sessionId?: string
  onClick?: () => void
  onOpenExternal?: () => void
  compact?: boolean
}): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const { path, sessionId, onClick, onOpenExternal, compact } = props
  const [size, setSize] = useState<number | undefined>(undefined)
  const [missing, setMissing] = useState(false)
  const [thumb, setThumb] = useState<React.ReactNode>(undefined)
  const kind = kindOf(path)

  useEffect(() => {
    let alive = true
    setSize(undefined)
    setMissing(false)
    void callPreviewRpc<{ size: number }>('workspaceFiles.stat', { path, sessionId })
      .then((value) => {
        if (alive && typeof value?.size === 'number') setSize(value.size)
      })
      .catch(() => {
        // 工具结果说写过了，但文件现在不在了（例如临时脚本被清理）。
        if (alive) setMissing(true)
      })
    return () => {
      alive = false
    }
  }, [path, sessionId])

  useEffect(() => {
    if (kind !== 'image') {
      setThumb(undefined)
      return undefined
    }
    let alive = true
    let objectUrl: string | null = null
    void callPreviewRpc<{ base64: string; mime: string }>('workspaceFiles.readBytes', { path, sessionId })
      .then((value) => {
        if (!alive) return
        const binary = atob(value.base64)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        objectUrl = URL.createObjectURL(new Blob([bytes], { type: value.mime || 'image/png' }))
        setThumb(<img className="wx-file-card__thumb" src={objectUrl} alt="" />)
      })
      .catch(() => undefined)
    return () => {
      alive = false
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [path, sessionId, kind])

  return (
    <FileCard
      path={path}
      size={size}
      thumbnail={thumb}
      onClick={onClick}
      onOpenExternal={onOpenExternal}
      compact={compact}
      error={missing}
      description={missing ? tUi('fileDoesNotExistOr') : undefined}
    />
  )
}