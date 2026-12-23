/**
 * 办公产物写入（P7-05 / P7-06 / P7-11 / P7-15）。
 *
 * 零第三方依赖：
 *   - DOCX：内置最小 ZIP 写入器 + word/document.xml；
 *   - CSV：直接写文本；
 *   - SVG：柱状图 / 折线图 / 简单图形；
 *   - ICS：日历事件；
 *   - EML：邮件草稿。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// ------------------------------------------------------------------ CRC32

const CRC_TABLE = (() => {
  const table = new Array<number>(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

// ------------------------------------------------------------------ ZIP

interface ZipEntry {
  name: string
  data: Buffer
}

function dosDateTime(date: Date): { time: number; date: number } {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() / 2) & 0x1f)
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { time, date: day }
}

function writeZip(entries: ZipEntry[]): Buffer {
  const now = dosDateTime(new Date())
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const compressed = zlib.deflateRawSync(entry.data)
    const crc = crc32(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(now.time, 10)
    local.writeUInt16LE(now.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(now.time, 12)
    central.writeUInt16LE(now.date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + compressed.length
  }
  const centralSize = centrals.reduce((sum, item) => sum + item.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, eocd])
}

// ------------------------------------------------------------------ DOCX

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** DOCX 段落：支持标题 / 加粗 / 斜体 / 字号 / 颜色 / 对齐 / 列表。 */
export interface DocxParagraph {
  text: string
  heading?: boolean
  bold?: boolean
  italic?: boolean
  /** 字号（半磅，32 = 16pt）。 */
  size?: number
  /** 十六进制颜色（不含 #）。 */
  color?: string
  align?: 'left' | 'center' | 'right' | 'justify'
  list?: 'bullet' | 'number'
  /** 段前 / 段后间距（twips，20 = 1pt）。 */
  spaceBefore?: number
  spaceAfter?: number
}

export interface DocxTable {
  type: 'table'
  headers: string[]
  rows: Array<Array<string | number>>
  /** 列宽（twips），缺省均分。 */
  widths?: number[]
}

export type DocxBlock = DocxParagraph | DocxTable | { type: 'pagebreak' }

const DOCX_ALIGN: Record<string, string> = {
  left: 'left',
  center: 'center',
  right: 'right',
  justify: 'both',
}

function docxRun(text: string, paragraph: DocxParagraph): string {
  const props: string[] = []
  if (paragraph.bold === true || paragraph.heading === true) props.push('<w:b/>')
  if (paragraph.italic === true) props.push('<w:i/>')
  if (paragraph.color !== undefined) props.push(`<w:color w:val="${escapeXml(paragraph.color)}"/>`)
  const size = paragraph.size ?? (paragraph.heading === true ? 32 : 22)
  props.push(`<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`)
  props.push('<w:rFonts w:ascii="Microsoft YaHei" w:eastAsia="Microsoft YaHei" w:hAnsi="Microsoft YaHei"/>')
  return `<w:r><w:rPr>${props.join('')}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`
}

function docxParagraphXml(paragraph: DocxParagraph, index: number): string {
  const pPr: string[] = []
  if (paragraph.heading === true) pPr.push('<w:pStyle w:val="Heading1"/>')
  if (paragraph.align !== undefined) pPr.push(`<w:jc w:val="${DOCX_ALIGN[paragraph.align] ?? 'left'}"/>`)
  if (paragraph.spaceBefore !== undefined || paragraph.spaceAfter !== undefined) {
    pPr.push(`<w:spacing w:before="${paragraph.spaceBefore ?? 0}" w:after="${paragraph.spaceAfter ?? 0}"/>`)
  }
  const prefix = paragraph.list === 'bullet' ? '• ' : paragraph.list === 'number' ? `${index + 1}. ` : ''
  return `<w:p><w:pPr>${pPr.join('')}</w:pPr>${docxRun(prefix + paragraph.text, paragraph)}</w:p>`
}

function docxTableXml(table: DocxTable): string {
  const columns = Math.max(1, table.headers.length, ...table.rows.map((row) => row.length))
  const widths = table.widths ?? Array.from({ length: columns }, () => Math.floor(9000 / columns))
  const border = '<w:top w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/>'
  const cell = (value: string | number, width: number, header: boolean): string =>
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF2FF"/>' : ''}</w:tcPr>` +
    `<w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>` +
    docxRun(String(value ?? ''), { text: '', bold: header, size: 20 }) +
    '</w:p></w:tc>'
  const row = (values: Array<string | number>, header: boolean): string =>
    `<w:tr>${Array.from({ length: columns }, (_, index) => cell(values[index] ?? '', widths[index] ?? 3000, header)).join('')}</w:tr>`
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' + border + '</w:tblBorders></w:tblPr>' +
    `<w:tblGrid>${widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>` +
    row(table.headers, true) +
    table.rows.map((values) => row(values, false)).join('') +
    '</w:tbl>'
  )
}

/** 写 DOCX：段落 / 标题 / 表格 / 分页，支持加粗、斜体、字号、颜色、对齐、列表。 */
export function writeDocx(filePath: string, blocks: Array<DocxBlock | { text: string; heading?: boolean }>): void {
  let listIndex = 0
  const body = blocks
    .map((block) => {
      if (block !== null && typeof block === 'object' && 'type' in block && block.type === 'pagebreak') {
        return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
      }
      if (block !== null && typeof block === 'object' && 'type' in block && block.type === 'table') {
        return docxTableXml(block)
      }
      const paragraph = block as DocxParagraph
      if (paragraph.list !== undefined) listIndex += 1
      else listIndex = 0
      return docxParagraphXml(paragraph, listIndex - 1)
    })
    .join('')
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:eastAsia="Microsoft YaHei" w:hAnsi="Microsoft YaHei"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="200" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>
</w:styles>`
  const zip = writeZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(document, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(documentRels, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(styles, 'utf8') },
  ])
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, zip)
}

// ------------------------------------------------------------------ CSV

export function writeCsv(filePath: string, rows: Array<Array<string | number>>): void {
  const escape = (value: string | number): string => {
    const text = String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  const text = rows.map((row) => row.map(escape).join(',')).join('\n')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  // UTF-8 BOM：Excel 在 Windows 上默认按 GBK 打开无 BOM 的 CSV，中文会乱码。
  fs.writeFileSync(filePath, `﻿${text}\n`, 'utf8')
}

// ------------------------------------------------------------------ PPTX

export { writePptx, PPTX_THEMES, type PptxSlide, type PptxTheme, type PptxThemeId, type PptxLayout, type PptxPreset } from './pptx.js'
export { writeXlsx, type XlsxSheet } from './xlsx.js'

// ------------------------------------------------------------------ SVG

export interface ChartInput {
  type: 'bar' | 'line'
  title: string
  labels: string[]
  values: number[]
  width?: number
  height?: number
}

export function chartSvg(input: ChartInput): string {
  const width = Math.max(320, input.width ?? 720)
  const height = Math.max(200, input.height ?? 420)
  const padding = { top: 40, right: 24, bottom: 60, left: 56 }
  const plotW = width - padding.left - padding.right
  const plotH = height - padding.top - padding.bottom
  const max = Math.max(1, ...input.values)
  const min = Math.min(0, ...input.values)
  const span = max - min || 1
  const points = input.values.map((value, index) => {
    const x = padding.left + (input.values.length === 1 ? plotW / 2 : (index / (input.values.length - 1)) * plotW)
    const y = padding.top + plotH - ((value - min) / span) * plotH
    return { x, y, value, label: input.labels[index] ?? String(index + 1) }
  })
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="${width / 2}" y="24" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#111">${escapeXml(input.title)}</text>`,
  ]
  // 坐标轴
  parts.push(
    `<line x1="${padding.left}" y1="${padding.top}" x2="${padding.left}" y2="${padding.top + plotH}" stroke="#999"/>`,
    `<line x1="${padding.left}" y1="${padding.top + plotH}" x2="${padding.left + plotW}" y2="${padding.top + plotH}" stroke="#999"/>`,
  )
  if (input.type === 'bar') {
    const barWidth = Math.max(8, plotW / Math.max(1, points.length) - 8)
    for (const point of points) {
      const barHeight = padding.top + plotH - point.y
      parts.push(
        `<rect x="${point.x - barWidth / 2}" y="${point.y}" width="${barWidth}" height="${Math.max(1, barHeight)}" fill="#4f7cff" rx="2"/>`,
        `<text x="${point.x}" y="${padding.top + plotH + 18}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#555">${escapeXml(point.label)}</text>`,
        `<text x="${point.x}" y="${point.y - 6}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#333">${point.value}</text>`,
      )
    }
  } else {
    const pathData = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' ')
    parts.push(`<path d="${pathData}" fill="none" stroke="#4f7cff" stroke-width="2"/>`)
    for (const point of points) {
      parts.push(
        `<circle cx="${point.x}" cy="${point.y}" r="3" fill="#4f7cff"/>`,
        `<text x="${point.x}" y="${padding.top + plotH + 18}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#555">${escapeXml(point.label)}</text>`,
      )
    }
  }
  parts.push('</svg>')
  return parts.join('\n')
}

export function writeSvg(filePath: string, svg: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, svg, 'utf8')
}

// ------------------------------------------------------------------ ICS / EML

export interface CalendarEvent {
  title: string
  start: string
  end: string
  description?: string
  location?: string
}

function icsDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value.replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

export function appendIcs(filePath: string, event: CalendarEvent): void {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Wexora//Calendar//CN',
    'BEGIN:VEVENT',
    `UID:${Date.now()}@wexora`,
    `DTSTAMP:${icsDate(new Date().toISOString())}`,
    `DTSTART:${icsDate(event.start)}`,
    `DTEND:${icsDate(event.end)}`,
    `SUMMARY:${event.title.replace(/\n/g, ' ')}`,
    ...(event.description === undefined ? [] : [`DESCRIPTION:${event.description.replace(/\n/g, '\\n')}`]),
    ...(event.location === undefined ? [] : [`LOCATION:${event.location}`]),
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''
  const body = existing.length === 0 ? lines.join('\r\n') : existing.replace(/END:VCALENDAR\s*$/, `${lines.slice(1, -1).join('\r\n')}\r\nEND:VCALENDAR`)
  fs.writeFileSync(filePath, `${body}\r\n`, 'utf8')
}

export function writeEml(
  filePath: string,
  input: { to: string; subject: string; body: string; cc?: string },
): void {
  const lines = [
    `To: ${input.to}`,
    ...(input.cc === undefined ? [] : [`Cc: ${input.cc}`]),
    `Subject: ${input.subject}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    input.body,
  ]
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, lines.join('\r\n'), 'utf8')
}
