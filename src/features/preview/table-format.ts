/**
 * 表格纯格式化工具（CSV / Markdown），供预览器、对话表格和单元测试共用。
 */

export type RawCell = string | number | null | undefined

export function normalizeCell(value: RawCell): string {
  if (value === null || value === undefined) return ''
  return String(value)
}

/** 按 RFC 4180 转义 CSV 字段。 */
export function csvEscapeField(value: RawCell): string {
  const text = normalizeCell(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

export function toCsv(rows: ReadonlyArray<ReadonlyArray<RawCell>>, bom = false): string {
  const text = rows.map((row) => row.map(csvEscapeField).join(',')).join('\r\n')
  return bom ? `﻿${text}` : text
}

/** 导出给 Excel 用的 UTF-8 BOM CSV，防止中文乱码。 */
export function toExcelCsvBlobParts(rows: ReadonlyArray<ReadonlyArray<RawCell>>): string {
  return toCsv(rows, true)
}

export function markdownCell(value: RawCell): string {
  return normalizeCell(value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
}

/** 生成 GFM 表格文本（header 为空时自动补列号表头）。 */
export function toMarkdownTable(
  header: ReadonlyArray<RawCell>,
  bodyRows: ReadonlyArray<ReadonlyArray<RawCell>>,
): string {
  const cols = Math.max(header.length, ...bodyRows.map((r) => r.length), 1)
  const head = Array.from({ length: cols }, (_, i) => markdownCell(header[i] ?? `列 ${i + 1}`))
  const lines = [`| ${head.join(' | ')} |`, `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`]
  for (const row of bodyRows) {
    lines.push(`| ${Array.from({ length: cols }, (_, i) => markdownCell(row[i])).join(' | ')} |`)
  }
  return lines.join('\n')
}

/** 数值感知比较：去千分位 / 百分号 / 常见货币符号后能转数字的按数值比。 */
export function compareTableValues(a: RawCell, b: RawCell): number {
  const sa = normalizeCell(a).trim()
  const sb = normalizeCell(b).trim()
  const na = toComparableNumber(sa)
  const nb = toComparableNumber(sb)
  if (na !== null && nb !== null && na !== nb) return na < nb ? -1 : 1
  if (na !== null && nb === null && sa !== '') return -1
  return sa.localeCompare(sb, 'zh-CN', { numeric: true, sensitivity: 'base' })
}

function toComparableNumber(text: string): number | null {
  if (text.length === 0) return null
  const cleaned = text.replace(/[,，¥$€£%\s]/g, '')
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(cleaned)) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export function columnLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}
