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

/** 写一个最小 DOCX（段落 + 标题）。 */
export function writeDocx(filePath: string, paragraphs: Array<{ text: string; heading?: boolean }>): void {
  const body = paragraphs
    .map((paragraph) => {
      const style = paragraph.heading === true ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ''
      return `<w:p>${style}<w:r><w:t xml:space="preserve">${escapeXml(paragraph.text)}</w:t></w:r></w:p>`
    })
    .join('')
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr/></w:body></w:document>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  const zip = writeZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(document, 'utf8') },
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
  fs.writeFileSync(filePath, `${text}\n`, 'utf8')
}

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
