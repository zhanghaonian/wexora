/**
 * 文档文本抽取（P2-09）。
 *
 * 零第三方依赖：
 *   - ZIP（docx / xlsx / pptx）用内置最小解包器 + zlib.inflateRawSync；
 *   - PDF 用 FlateDecode + 文本操作符（Tj / TJ）的简易抽取；
 *   - 纯文本直接读。
 *
 * 不处理加密 PDF、扫描件 OCR、复杂排版；这些场景返回空文本或明确报错。
 */
import fs from 'node:fs'
import zlib from 'node:zlib'

export type DocumentKind = 'text' | 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'unsupported'

export interface DocumentText {
  kind: DocumentKind
  text: string
  truncated: boolean
}

const MAX_TEXT_CHARS = 2_000_000

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, '&')
}

function stripXml(value: string): string {
  return decodeXmlEntities(
    value
      .replace(/<w:tab\s*\/>/g, '\t')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<a:br\s*\/>/g, '\n')
      .replace(/<[^>]+>/g, ''),
  )
}

// ------------------------------------------------------------------ ZIP

interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

function readUInt16(buffer: Buffer, offset: number): number {
  return buffer.readUInt16LE(offset)
}

function readUInt32(buffer: Buffer, offset: number): number {
  return buffer.readUInt32LE(offset)
}

function findEocd(buffer: Buffer): number {
  const min = Math.max(0, buffer.length - 65_557)
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (readUInt32(buffer, offset) === 0x06054b50) return offset
  }
  return -1
}

function readZipEntries(buffer: Buffer): ZipEntry[] {
  const eocd = findEocd(buffer)
  if (eocd < 0) throw new Error('not a zip: EOCD not found')
  const count = readUInt16(buffer, eocd + 10)
  let offset = readUInt32(buffer, eocd + 16)
  const entries: ZipEntry[] = []
  for (let index = 0; index < count; index += 1) {
    if (readUInt32(buffer, offset) !== 0x02014b50) break
    const method = readUInt16(buffer, offset + 10)
    const compressedSize = readUInt32(buffer, offset + 20)
    const uncompressedSize = readUInt32(buffer, offset + 24)
    const nameLength = readUInt16(buffer, offset + 28)
    const extraLength = readUInt16(buffer, offset + 30)
    const commentLength = readUInt16(buffer, offset + 32)
    const localOffset = readUInt32(buffer, offset + 42)
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function readZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const offset = entry.localOffset
  if (readUInt32(buffer, offset) !== 0x04034b50) throw new Error(`bad local header: ${entry.name}`)
  const nameLength = readUInt16(buffer, offset + 26)
  const extraLength = readUInt16(buffer, offset + 28)
  const start = offset + 30 + nameLength + extraLength
  const compressed = buffer.subarray(start, start + entry.compressedSize)
  if (entry.method === 0) return compressed
  if (entry.method === 8) return zlib.inflateRawSync(compressed)
  throw new Error(`unsupported zip method ${entry.method}: ${entry.name}`)
}

function readZipFiles(buffer: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  for (const entry of readZipEntries(buffer)) {
    if (entry.name.endsWith('/')) continue
    try {
      files.set(entry.name, readZipEntry(buffer, entry))
    } catch {
      /* 单个条目失败跳过 */
    }
  }
  return files
}

// ------------------------------------------------------------------ PDF

function decodePdfString(value: string): string {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] as string
    if (char !== '\\') {
      out += char
      continue
    }
    index += 1
    const next = value[index]
    if (next === undefined) break
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (/[0-7]/.test(next)) {
      let octal = next
      for (let count = 0; count < 2; count += 1) {
        const digit = value[index + 1]
        if (digit === undefined || !/[0-7]/.test(digit)) break
        octal += digit
        index += 1
      }
      out += String.fromCharCode(Number.parseInt(octal, 8))
    } else out += next
  }
  return out
}

function extractPdfText(buffer: Buffer): string {
  const chunks: string[] = []
  const latin = buffer.toString('latin1')
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  for (let match = streamRe.exec(latin); match !== null; match = streamRe.exec(latin)) {
    const raw = Buffer.from(match[1] as string, 'latin1')
    let data: Buffer
    try {
      data = zlib.inflateSync(raw)
    } catch {
      data = raw
    }
    const text = data.toString('latin1')
    // (text) Tj
    for (const item of text.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) {
      chunks.push(decodePdfString(item[1] as string))
    }
    // [(a) -12 (b)] TJ
    for (const item of text.matchAll(/\[((?:[^\[\]]|\\.)*)\]\s*TJ/g)) {
      for (const part of (item[1] as string).matchAll(/\(((?:\\.|[^\\)])*)\)/g)) {
        chunks.push(decodePdfString(part[1] as string))
      }
    }
    // <hex> Tj
    for (const item of text.matchAll(/<([0-9a-fA-F\s]+)>\s*Tj/g)) {
      const hex = (item[1] as string).replace(/\s+/g, '')
      if (hex.length % 2 === 0 && hex.length > 0) {
        chunks.push(Buffer.from(hex, 'hex').toString('utf8'))
      }
    }
    if (chunks.join('').length > MAX_TEXT_CHARS) break
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS)
}

// ------------------------------------------------------------------ Office

function extractDocx(buffer: Buffer): string {
  const files = readZipFiles(buffer)
  const xml = files.get('word/document.xml')
  if (xml === undefined) return ''
  return stripXml(xml.toString('utf8')).replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT_CHARS)
}

function extractXlsx(buffer: Buffer): string {
  const files = readZipFiles(buffer)
  const sharedXml = files.get('xl/sharedStrings.xml')?.toString('utf8') ?? ''
  const shared: string[] = []
  for (const item of sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    const text = [...(item[1] as string).matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
      .map((part) => decodeXmlEntities(part[1] as string))
      .join('')
    shared.push(text)
  }
  const sheet = files.get('xl/worksheets/sheet1.xml')?.toString('utf8') ?? ''
  const rows: string[] = []
  for (const row of sheet.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = []
    for (const cell of (row[1] as string).matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1] as string
      const body = cell[2] as string
      const value = body.match(/<v>([\s\S]*?)<\/v>/)?.[1]
      if (value === undefined) continue
      if (/t="s"/.test(attrs)) {
        const index = Number(value)
        cells.push(shared[index] ?? '')
      } else {
        cells.push(decodeXmlEntities(value))
      }
    }
    if (cells.length > 0) rows.push(cells.join('\t'))
  }
  return rows.join('\n').slice(0, MAX_TEXT_CHARS)
}

function extractPptx(buffer: Buffer): string {
  const files = readZipFiles(buffer)
  const slides = [...files.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const out: string[] = []
  for (const name of slides) {
    const xml = files.get(name)?.toString('utf8') ?? ''
    const texts = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((item) =>
      decodeXmlEntities(item[1] as string),
    )
    if (texts.length > 0) out.push(texts.join(' '))
  }
  return out.join('\n\n').slice(0, MAX_TEXT_CHARS)
}

// ------------------------------------------------------------------ 入口

export function extractDocumentText(buffer: Buffer, filePath: string): DocumentText {
  const ext = filePath.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  if (['txt', 'md', 'markdown', 'mdx', 'json', 'csv', 'tsv', 'log', 'xml', 'yaml', 'yml', 'toml', 'ini'].includes(ext)) {
    const text = buffer.toString('utf8')
    return { kind: 'text', text: text.slice(0, MAX_TEXT_CHARS), truncated: text.length > MAX_TEXT_CHARS }
  }
  if (ext === 'pdf') {
    const text = extractPdfText(buffer)
    return { kind: 'pdf', text, truncated: text.length >= MAX_TEXT_CHARS }
  }
  if (ext === 'docx') {
    const text = extractDocx(buffer)
    return { kind: 'docx', text, truncated: text.length >= MAX_TEXT_CHARS }
  }
  if (ext === 'xlsx') {
    const text = extractXlsx(buffer)
    return { kind: 'xlsx', text, truncated: text.length >= MAX_TEXT_CHARS }
  }
  if (ext === 'pptx') {
    const text = extractPptx(buffer)
    return { kind: 'pptx', text, truncated: text.length >= MAX_TEXT_CHARS }
  }
  return { kind: 'unsupported', text: '', truncated: false }
}

export function extractDocumentFile(filePath: string): DocumentText {
  const buffer = fs.readFileSync(filePath)
  return extractDocumentText(buffer, filePath)
}
