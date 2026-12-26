/**
 * 交付物的类型 / 大小 / 图标判定（内联工具卡片与回合尾部产出文件行共用）。
 *
 * 交付物 = 模型通过变更类工具（`write_file` / `edit_file`）写出的文件。这里把
 * 「是什么类型的文件、该显示什么图标、多大」集中在一处，避免两处渲染各写一套。
 */

import { WEXORA_PREVIEW_NS } from './locales'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'

/** 交付物大类：决定图标与标签。 */
export type DeliverableKind = 'image' | 'document' | 'code' | 'sheet' | 'slides' | 'pdf' | 'other'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'])
const DOCUMENT_EXTENSIONS = new Set(['md', 'markdown', 'mdx', 'txt', 'doc', 'docx', 'rtf', 'odt'])
const CODE_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'json', 'css', 'scss', 'less', 'html', 'htm', 'xml',
  'py', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'sql', 'sh', 'bat', 'ps1',
  'yml', 'yaml', 'toml', 'ini', 'vue', 'svelte',
])
const SHEET_EXTENSIONS = new Set(['xls', 'xlsx', 'csv', 'tsv', 'ods'])
const SLIDES_EXTENSIONS = new Set(['ppt', 'pptx', 'odp'])

export function extensionOf(path: string): string {
  const match = /\.([^./\\]+)$/.exec(path)
  return match === null ? '' : match[1].toLowerCase()
}

export function baseName(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || path
}

/** 按扩展名判定交付物大类。 */
export function kindOf(path: string): DeliverableKind {
  const ext = extensionOf(path)
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (DOCUMENT_EXTENSIONS.has(ext)) return 'document'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  if (SHEET_EXTENSIONS.has(ext)) return 'sheet'
  if (SLIDES_EXTENSIONS.has(ext)) return 'slides'
  if (ext === 'pdf') return 'pdf'
  return 'other'
}

/** 大类 → 中文标签（卡片右上角的类型标签）。 */
export const KIND_LABELS: Record<DeliverableKind, string> = {
  image: 'image',
  document: 'document',
  code: 'code',
  sheet: 'spreadsheet',
  slides: 'slides',
  pdf: 'PDF',
  other: 'file',
}

/** 大类 → 图标（未指定时用通用的编辑图标）。 */
export function KindIcon({ kind, size = 16 }: { kind: DeliverableKind; size?: number }): React.JSX.Element {
  switch (kind) {
    case 'image':
      return <P.IconBrowseOutline16 size={size} />
    case 'code':
      return <P.IconCodeOutline16 size={size} />
    case 'sheet':
      return <P.IconChecklistOutline14 size={size} />
    case 'slides':
      return <P.IconProjectAddOutline16 size={size} />
    case 'pdf':
      return <P.IconPaperclipOutline16 size={size} />
    case 'document':
      return <P.IconEditOutline16 size={size} />
    default:
      return <P.IconEditOutline16 size={size} />
  }
}

/** 字节数 → 人类可读大小。 */
export function formatSize(size: number): string {
  if (!Number.isFinite(size) || size < 0) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}
