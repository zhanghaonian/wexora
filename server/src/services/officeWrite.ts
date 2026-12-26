/**
 * 办公产物写入（DOCX / CSV / SVG 图表 / ICS / EML，并转导 PPTX / XLSX）。
 *
 * 零第三方依赖：
 *   - DOCX：内置 ZIP 写入器 + OOXML，支持 1-3 级标题、表格、图片、引用 / 代码块、页眉页脚与页码；
 *   - CSV：UTF-8 BOM（Excel 中文不乱码）；
 *   - SVG：多系列柱状 / 折线 / 面积 / 饼图 / 环形图，支持负值与图例；
 *   - ICS / EML：日历与邮件草稿。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { detectImageMeta } from '../utils/imageMeta.js'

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
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export interface DocxParagraph {
  text: string
  heading?: boolean
  /** 标题级别 1-3；优先于 heading。 */
  level?: 1 | 2 | 3
  /** 段落样式变体：引用 / 代码块 / 高亮提示框。 */
  type?: 'paragraph' | 'quote' | 'code' | 'callout'
  bold?: boolean
  italic?: boolean
  /** 字号（半磅，32 = 16pt）。 */
  size?: number
  /** 十六进制颜色（不含 #）。 */
  color?: string
  align?: 'left' | 'center' | 'right' | 'justify'
  list?: 'bullet' | 'number'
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

export interface DocxImage {
  type: 'image'
  /** 绝对路径（工具层先通过 registry.resolvePath 校验在工作区内）。 */
  path: string
  alt?: string
  /** 显示宽度（厘米），默认按原图比例缩放到版心宽度内。 */
  widthCm?: number
  align?: 'left' | 'center' | 'right'
}

export type DocxBlock = DocxParagraph | DocxTable | { type: 'pagebreak' } | DocxImage

export interface DocxOptions {
  headerText?: string
  footerText?: string
  pageNumbers?: boolean
  /** 文档标题（写入页眉与核心元数据）。 */
  title?: string
  author?: string
}

const DOCX_ALIGN: Record<string, string> = {
  left: 'left',
  center: 'center',
  right: 'right',
  justify: 'both',
}

function docxRun(text: string, paragraph: DocxParagraph, font?: string): string {
  const props: string[] = []
  if (paragraph.bold === true || paragraph.heading === true || (paragraph.level !== undefined && paragraph.level > 0)) props.push('<w:b/>')
  if (paragraph.italic === true) props.push('<w:i/>')
  if (paragraph.color !== undefined) props.push(`<w:color w:val="${escapeXml(paragraph.color.replace(/^#/, ''))}"/>`)
  const size = paragraph.size ?? (paragraph.level !== undefined && paragraph.level > 0 ? (paragraph.level === 1 ? 32 : paragraph.level === 2 ? 28 : 24) : paragraph.heading === true ? 32 : 22)
  props.push(`<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`)
  const family = font ?? (paragraph.type === 'code' ? 'Consolas' : 'Microsoft YaHei')
  props.push(`<w:rFonts w:ascii="${escapeXml(family)}" w:eastAsia="Microsoft YaHei" w:hAnsi="${escapeXml(family)}"/>`)
  const content = String(text ?? '')
    .split('\n')
    .map((line) => `<w:t xml:space="preserve">${escapeXml(line)}</w:t>`)
    .join('<w:br/>')
  return `<w:r><w:rPr>${props.join('')}</w:rPr>${content}</w:r>`
}

function docxParagraphXml(paragraph: DocxParagraph, index: number): string {
  const pPr: string[] = []
  const level = paragraph.level ?? (paragraph.heading === true ? 1 : 0)
  if (level >= 1 && level <= 3) pPr.push(`<w:pStyle w:val="Heading${level}"/>`)
  if (paragraph.align !== undefined) pPr.push(`<w:jc w:val="${DOCX_ALIGN[paragraph.align] ?? 'left'}"/>`)
  if (paragraph.spaceBefore !== undefined || paragraph.spaceAfter !== undefined || paragraph.type === 'quote' || paragraph.type === 'code' || paragraph.type === 'callout') {
    const before = paragraph.spaceBefore ?? (paragraph.type !== undefined && paragraph.type !== 'paragraph' ? 120 : 0)
    const after = paragraph.spaceAfter ?? (paragraph.type !== undefined && paragraph.type !== 'paragraph' ? 120 : 0)
    pPr.push(`<w:spacing w:before="${before}" w:after="${after}" w:line="320" w:lineRule="auto"/>`)
  }
  if (paragraph.type === 'quote' || paragraph.type === 'callout' || paragraph.type === 'code') {
    const fill = paragraph.type === 'quote' ? 'F4F6FA' : paragraph.type === 'callout' ? 'EEF3FF' : 'F6F8FA'
    pPr.push(`<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`)
    pPr.push(`<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="${paragraph.type === 'callout' ? '2F6BFF' : 'CBD5E1'}"/></w:pBdr>`)
    pPr.push('<w:ind w:left="180" w:right="120"/>')
  }
  const prefix = paragraph.list === 'bullet' ? '• ' : paragraph.list === 'number' ? `${index + 1}. ` : ''
  const italic = paragraph.type === 'quote' && paragraph.italic === undefined ? true : paragraph.italic
  return `<w:p><w:pPr>${pPr.join('')}</w:pPr>${docxRun(prefix + paragraph.text, { ...paragraph, italic }, paragraph.type === 'code' ? 'Consolas' : undefined)}</w:p>`
}

function docxTableXml(table: DocxTable): string {
  const columns = Math.max(1, table.headers.length, ...table.rows.map((row) => row.length))
  const widths = table.widths && table.widths.length >= columns
    ? table.widths.slice(0, columns)
    : Array.from({ length: columns }, () => Math.floor(9000 / columns))
  const border = '<w:top w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7E5"/>'
  const cell = (value: string | number, width: number, header: boolean, zebra: boolean): string =>
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF2FF"/>' : zebra ? '<w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/>' : ''}<w:tcMar><w:top w:w="60" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar></w:tcPr>` +
    `<w:p><w:pPr><w:spacing w:before="20" w:after="20"/></w:pPr>` +
    docxRun(String(value ?? ''), { text: '', bold: header, size: 20 }) +
    '</w:p></w:tc>'
  const row = (values: Array<string | number>, header: boolean, zebra: boolean): string =>
    `<w:tr>${header ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${Array.from({ length: columns }, (_, index) => cell(values[index] ?? '', widths[index] ?? 3000, header, zebra)).join('')}</w:tr>`
  return (
    '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' + border + '</w:tblBorders></w:tblPr>' +
    `<w:tblGrid>${widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>` +
    row(table.headers, true, false) +
    table.rows.map((values, index) => row(values, false, index % 2 === 1)).join('') +
    '</w:tbl><w:p/>'
  )
}

interface EmbeddedDocxImage {
  relId: string
  xml: string
  entry: ZipEntry
  contentTypeDefault?: { ext: string; mime: string }
}

function docxImageBlock(image: DocxImage, index: number, rId: string): EmbeddedDocxImage {
  if (!fs.existsSync(image.path)) throw new Error(`DOCX 图片不存在：${image.path}`)
  const buffer = fs.readFileSync(image.path)
  const meta = detectImageMeta(buffer)
  if (meta.mimeType !== 'image/png' && meta.mimeType !== 'image/jpeg') {
    throw new Error(`DOCX 仅支持嵌入 PNG / JPEG 图片（当前 ${meta.mimeType}）：${image.path}`)
  }
  const pxW = meta.width ?? 800
  const pxH = meta.height ?? 600
  const naturalCx = Math.round(pxW * 9525)
  const naturalCy = Math.round(pxH * 9525)
  const maxCx = image.widthCm !== undefined ? Math.round(image.widthCm * 360000) : Math.min(5_580_000, naturalCx)
  const clampedCx = Math.max(360000, Math.min(6_000_000, maxCx))
  const cy = Math.round((clampedCx * naturalCy) / Math.max(1, naturalCx))
  const jc = DOCX_ALIGN[image.align ?? 'center'] ?? 'center'
  const xml =
    `<w:p><w:pPr><w:jc w:val="${jc}"/></w:pPr><w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<wp:extent cx="${clampedCx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
    `<wp:docPr id="${index + 1}" name="Picture ${index + 1}" descr="${escapeXml(image.alt ?? path.basename(image.path))}"/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="${index}" name="${escapeXml(path.basename(image.path))}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${rId}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${clampedCx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
  const ext = meta.ext === 'jpg' ? 'jpg' : 'png'
  return {
    relId: rId,
    xml,
    entry: { name: `word/media/image${index + 1}.${ext}`, data: buffer },
    contentTypeDefault: { ext, mime: meta.mimeType },
  }
}

export function writeDocx(
  filePath: string,
  blocks: Array<DocxBlock | { text: string; heading?: boolean }>,
  options: DocxOptions = {},
): void {
  let listIndex = 0
  let imageIndex = 0
  const images: EmbeddedDocxImage[] = []
  const nextRelId = () => `rId${100 + imageIndex}`
  const body = blocks
    .map((block) => {
      if (block !== null && typeof block === 'object' && 'type' in block && block.type === 'pagebreak') {
        listIndex = 0
        return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
      }
      if (block !== null && typeof block === 'object' && 'type' in block && block.type === 'table') {
        listIndex = 0
        return docxTableXml(block)
      }
      if (block !== null && typeof block === 'object' && 'type' in block && block.type === 'image') {
        listIndex = 0
        const rId = nextRelId()
        const rendered = docxImageBlock(block, imageIndex, rId)
        imageIndex += 1
        images.push(rendered)
        return rendered.xml
      }
      const paragraph = block as DocxParagraph
      if (paragraph.list !== undefined) listIndex += 1
      else listIndex = 0
      return docxParagraphXml(paragraph, listIndex - 1)
    })
    .join('')

  const headerText = options.headerText ?? options.title
  const hasHeader = headerText !== undefined && headerText.trim().length > 0
  const hasFooter = (options.footerText !== undefined && options.footerText.trim().length > 0) || options.pageNumbers === true
  const headerRef = hasHeader ? '<w:headerReference w:type="default" r:id="rId2"/>' : ''
  const footerRef = hasFooter ? '<w:footerReference w:type="default" r:id="rId3"/>' : ''
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr>${headerRef}${footerRef}<w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="png" ContentType="image/png"/>
<Default Extension="jpg" ContentType="image/jpeg"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
${hasHeader ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' : ''}
${hasFooter ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' : ''}
${options.title !== undefined || options.author !== undefined ? '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' : ''}
</Types>`
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
${options.title !== undefined || options.author !== undefined ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' : ''}
</Relationships>`
  const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
${hasHeader ? '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>' : ''}
${hasFooter ? '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>' : ''}
${images.map((img) => `<Relationship Id="${img.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${img.entry.name.split('/').pop()}"/>`).join('\n')}
</Relationships>`
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Microsoft YaHei" w:eastAsia="Microsoft YaHei" w:hAnsi="Microsoft YaHei"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="340" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="111827"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="1E3A8A"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:color w:val="1F2937"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>
</w:styles>`

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(document, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(documentRels, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(styles, 'utf8') },
    ...images.map((img) => img.entry),
  ]
  if (hasHeader) {
    entries.push({
      name: 'word/header1.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="right"/></w:pPr>${docxRun(headerText ?? '', { text: '', size: 18, color: '6B7280' })}</w:p></w:hdr>`,
        'utf8',
      ),
    })
  }
  if (hasFooter) {
    const footerRun = options.footerText !== undefined ? docxRun(options.footerText, { text: '', size: 18, color: '6B7280' }) : ''
    const pageField = options.pageNumbers === true
      ? `${options.footerText !== undefined ? docxRun('  ·  第 ', { text: '', size: 18, color: '6B7280' }) : ''}<w:fldSimple w:instr="PAGE"><w:r><w:rPr><w:sz w:val="18"/><w:color w:val="6B7280"/></w:rPr><w:t>1</w:t></w:r></w:fldSimple>${options.footerText !== undefined ? docxRun(' 页', { text: '', size: 18, color: '6B7280' }) : ''}`
      : ''
    entries.push({
      name: 'word/footer1.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="center"/></w:pPr>${footerRun}${pageField}</w:p></w:ftr>`,
        'utf8',
      ),
    })
  }
  if (options.title !== undefined || options.author !== undefined) {
    entries.push({
      name: 'docProps/core.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXml(options.title ?? '')}</dc:title><dc:creator>${escapeXml(options.author ?? 'Wexora')}</dc:creator></cp:coreProperties>`,
        'utf8',
      ),
    })
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, writeZip(entries))
}

// ------------------------------------------------------------------ CSV

export function writeCsv(filePath: string, rows: Array<Array<string | number>>): void {
  const escape = (value: string | number): string => {
    const text = String(value)
    // 防 Excel CSV 公式注入：以 = / + / @ 开头的非数值文本加前导单引号。
    const safe = /^[=+@]/.test(text) && !/^[-+]?\d+(\.\d+)?$/.test(text) ? `'${text}` : text
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
  }
  const text = rows.map((row) => row.map(escape).join(',')).join('\r\n')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  // UTF-8 BOM：Excel 在 Windows 上默认按 GBK 打开无 BOM 的 CSV，中文会乱码。
  fs.writeFileSync(filePath, `﻿${text}\r\n`, 'utf8')
}

// ------------------------------------------------------------------ PPTX / XLSX

export { writePptx, PPTX_THEMES, type PptxSlide, type PptxTheme, type PptxThemeId, type PptxLayout, type PptxPreset, type PptxChartSpec, type PptxMetric } from './pptx.js'
export { writeXlsx, type XlsxSheet, type XlsxCellValue, type XlsxFormulaCell, type XlsxColumnFormat } from './xlsx.js'

// ------------------------------------------------------------------ SVG 图表

export interface ChartSeriesInput {
  name: string
  values: number[]
  color?: string
}

export interface ChartInput {
  type: 'bar' | 'line' | 'area' | 'pie' | 'donut'
  title: string
  labels: string[]
  values: number[]
  series?: ChartSeriesInput[]
  subtitle?: string
  width?: number
  height?: number
  background?: string
  dark?: boolean
  showValues?: boolean
}

const DEFAULT_PALETTE = ['#4f7cff', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#06b6d4', '#ec4899', '#64748b']

function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) return [0, max === 0 ? 1 : max]
  const rawStep = (max - min) / count
  const mag = 10 ** Math.floor(Math.log10(Math.abs(rawStep)))
  const residual = rawStep / mag
  const nice = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 2.5 ? 2.5 : residual <= 5 ? 5 : 10
  const step = nice * mag
  const start = Math.floor(min / step) * step
  const ticks: number[] = []
  for (let v = start; v <= max + step * 0.5; v += step) {
    ticks.push(Math.abs(v) < 1e-12 ? 0 : Number(v.toFixed(8)))
    if (ticks.length > 20) break
  }
  return ticks
}

function fmtNum(value: number): string {
  if (Math.abs(value) >= 100_000_000) return `${(value / 100_000_000).toFixed(1)}亿`
  if (Math.abs(value) >= 10_000) return `${(value / 10_000).toFixed(1)}万`
  if (Math.abs(value) >= 1000) return value.toLocaleString('en-US', { maximumFractionDigits: 0 })
  return Number(value.toFixed(2)).toString()
}

export function chartSvg(input: ChartInput): string {
  const width = Math.max(320, input.width ?? 860)
  const height = Math.max(220, input.height ?? 480)
  const dark = input.dark === true
  const bg = input.background ?? (dark ? '#0B1224' : '#FFFFFF')
  const textColor = dark ? '#E8EEFA' : '#111827'
  const mutedColor = dark ? '#94A3B8' : '#64748B'
  const gridColor = dark ? '#263554' : '#E5E7EB'
  const titleColor = dark ? '#FFFFFF' : '#0F172A'
  const seriesList: ChartSeriesInput[] =
    Array.isArray(input.series) && input.series.length > 0
      ? input.series.map((s) => ({ name: s.name, values: s.values.map(Number), ...(s.color !== undefined ? { color: s.color } : {}) }))
      : [{ name: '数据', values: (input.values ?? []).map(Number) }]
  const colorOf = (index: number, custom?: string): string => custom ?? DEFAULT_PALETTE[index % DEFAULT_PALETTE.length] ?? '#4f7cff'
  const font = 'font-family="Microsoft YaHei, PingFang SC, sans-serif"'

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs><filter id="shadow" x="-10%" y="-10%" width="120%" height="120%"><feDropShadow dx="0" dy="4" stdDeviation="10" flood-color="#0F172A" flood-opacity="0.06"/></filter></defs>`,
    `<rect width="${width}" height="${height}" rx="16" fill="${bg}"/>`,
    `<text x="${width / 2}" y="34" text-anchor="middle" ${font} font-size="21" font-weight="700" fill="${titleColor}">${escapeXml(input.title)}</text>`,
  ]
  if (input.subtitle !== undefined && input.subtitle !== '') {
    parts.push(`<text x="${width / 2}" y="56" text-anchor="middle" ${font} font-size="12" fill="${mutedColor}">${escapeXml(input.subtitle)}</text>`)
  }

  if (input.type === 'pie' || input.type === 'donut') {
    const source = seriesList[0]?.values ?? []
    const total = source.reduce((sum, v) => sum + (Number.isFinite(v) && v > 0 ? v : 0), 0) || 1
    const cx = width * 0.36
    const cy = height * 0.54 + (input.subtitle ? 10 : 0)
    const r = Math.min(width * 0.27, height * 0.34)
    let angle = -Math.PI / 2
    source.forEach((rawValue, index) => {
      const value = Number.isFinite(rawValue) && rawValue > 0 ? rawValue : 0
      if (value <= 0) return
      const sliceAngle = (value / total) * Math.PI * 2
      const nextAngle = angle + sliceAngle
      const color = colorOf(index, seriesList[0]?.color)
      if (sliceAngle >= Math.PI * 2 - 0.001) {
        parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`)
      } else {
        const x1 = cx + Math.cos(angle) * r
        const y1 = cy + Math.sin(angle) * r
        const x2 = cx + Math.cos(nextAngle) * r
        const y2 = cy + Math.sin(nextAngle) * r
        const largeArc = sliceAngle > Math.PI ? 1 : 0
        parts.push(`<path d="M${cx},${cy} L${x1.toFixed(2)},${y1.toFixed(2)} A${r},${r} 0 ${largeArc} 1 ${x2.toFixed(2)},${y2.toFixed(2)} Z" fill="${color}" stroke="${bg}" stroke-width="2"/>`)
      }
      const midAngle = angle + sliceAngle / 2
      if (sliceAngle / (Math.PI * 2) >= 0.04) {
        const labelR = r * 0.66
        parts.push(`<text x="${(cx + Math.cos(midAngle) * labelR).toFixed(1)}" y="${(cy + Math.sin(midAngle) * labelR).toFixed(1)}" text-anchor="middle" dominant-baseline="central" ${font} font-size="13" font-weight="700" fill="#FFFFFF">${((value / total) * 100).toFixed(1)}%</text>`)
      }
      angle = nextAngle
    })
    if (input.type === 'donut') {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r * 0.58}" fill="${bg}"/>`)
      parts.push(`<text x="${cx}" y="${cy - 8}" text-anchor="middle" ${font} font-size="24" font-weight="800" fill="${textColor}">${fmtNum(total)}</text>`)
      parts.push(`<text x="${cx}" y="${cy + 18}" text-anchor="middle" ${font} font-size="12" fill="${mutedColor}">合计</text>`)
    }
    const legendX = width * 0.64
    const startY = Math.max(86, cy - source.length * 17)
    input.labels.slice(0, source.length).forEach((label, index) => {
      const y = startY + index * 34
      parts.push(`<rect x="${legendX}" y="${y - 11}" width="14" height="14" rx="4" fill="${colorOf(index)}"/>`)
      parts.push(`<text x="${legendX + 24}" y="${y + 1}" ${font} font-size="14" fill="${textColor}">${escapeXml(label.length > 16 ? label.slice(0, 16) + '…' : label)}</text>`)
    })
  } else {
    const padding = { top: input.subtitle ? 92 : 74, right: 30, bottom: 76, left: 74 }
    const plotW = width - padding.left - padding.right
    const plotH = height - padding.top - padding.bottom
    const allValues = seriesList.flatMap((s) => s.values.filter((v) => Number.isFinite(v)))
    const rawMin = Math.min(0, ...allValues)
    const rawMax = Math.max(0, ...allValues)
    const minVal = input.type === 'area' ? Math.min(0, rawMin) : rawMin
    const maxVal = rawMax === minVal ? minVal + 1 : rawMax
    const ticks = niceTicks(minVal, maxVal, 5)
    const axisMin = Math.min(minVal, ticks[0] ?? minVal)
    const axisMax = Math.max(maxVal, ticks[ticks.length - 1] ?? maxVal)
    const span = axisMax - axisMin || 1
    const yOf = (value: number): number => padding.top + plotH - ((value - axisMin) / span) * plotH
    const yZero = yOf(Math.max(axisMin, Math.min(axisMax, 0)))

    for (const tick of ticks) {
      const y = yOf(tick)
      parts.push(
        `<line x1="${padding.left}" y1="${y}" x2="${padding.left + plotW}" y2="${y}" stroke="${gridColor}" stroke-width="1"/>`,
        `<text x="${padding.left - 10}" y="${y + 4}" text-anchor="end" ${font} font-size="11" fill="${mutedColor}">${escapeXml(fmtNum(tick))}</text>`,
      )
    }
    parts.push(`<line x1="${padding.left}" y1="${yZero}" x2="${padding.left + plotW}" y2="${yZero}" stroke="${mutedColor}" stroke-width="1.2"/>`)

    const labelCount = input.labels.length
    const labelStep = Math.max(1, Math.ceil(labelCount / Math.max(4, Math.floor(plotW / 68))))
    input.labels.forEach((label, index) => {
      if (index % labelStep !== 0) return
      const x = padding.left + ((index + 0.5) / Math.max(1, labelCount)) * plotW
      const short = label.length > 10 ? `${label.slice(0, 9)}…` : label
      parts.push(`<text x="${x.toFixed(1)}" y="${padding.top + plotH + 24}" text-anchor="middle" ${font} font-size="11" fill="${mutedColor}">${escapeXml(short)}</text>`)
    })

    const showLegend = seriesList.length > 1
    if (showLegend) {
      let lx = padding.left
      seriesList.forEach((s, index) => {
        parts.push(`<rect x="${lx}" y="${padding.top - 26}" width="12" height="12" rx="3" fill="${colorOf(index, s.color)}"/>`)
        parts.push(`<text x="${lx + 18}" y="${padding.top - 16}" ${font} font-size="12" fill="${textColor}">${escapeXml(s.name)}</text>`)
        lx += Math.max(80, s.name.length * 13 + 36)
      })
    }

    if (input.type === 'bar') {
      const groupW = plotW / Math.max(1, labelCount)
      const barSlot = (groupW * 0.74) / Math.max(1, seriesList.length)
      seriesList.forEach((s, sIndex) => {
        const color = colorOf(sIndex, s.color)
        s.values.slice(0, labelCount).forEach((value, index) => {
          if (!Number.isFinite(value)) return
          const y = yOf(value)
          const barH = Math.max(1, Math.abs(yZero - y))
          const topY = value >= 0 ? y : yZero
          const x = padding.left + index * groupW + groupW * 0.13 + sIndex * barSlot
          parts.push(`<rect x="${x.toFixed(1)}" y="${topY.toFixed(1)}" width="${Math.max(2, barSlot - 2).toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${color}"/>`)
          if (input.showValues !== false && labelCount * seriesList.length <= 40) {
            parts.push(`<text x="${(x + Math.max(2, barSlot - 2) / 2).toFixed(1)}" y="${(value >= 0 ? topY - 6 : topY + barH + 14).toFixed(1)}" text-anchor="middle" ${font} font-size="10" fill="${mutedColor}">${escapeXml(fmtNum(value))}</text>`)
          }
        })
      })
    } else {
      seriesList.forEach((s, sIndex) => {
        const color = colorOf(sIndex, s.color)
        const points = s.values.slice(0, labelCount).map((value, index) => ({
          x: padding.left + ((index + 0.5) / Math.max(1, labelCount)) * plotW,
          y: yOf(Number.isFinite(value) ? value : 0),
        }))
        if (points.length === 0) return
        const pathData = points.map((p, index) => `${index === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
        if (input.type === 'area') {
          const areaData = `${pathData} L${points[points.length - 1]!.x.toFixed(1)},${yZero.toFixed(1)} L${points[0]!.x.toFixed(1)},${yZero.toFixed(1)} Z`
          parts.push(`<path d="${areaData}" fill="${color}" fill-opacity="0.18"/>`)
        }
        parts.push(`<path d="${pathData}" fill="none" stroke="${color}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`)
        for (const p of points) {
          parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="${bg}" stroke="${color}" stroke-width="2.2"/>`)
        }
      })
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

function icsEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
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
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${Date.now()}-${Math.random().toString(36).slice(2, 8)}@wexora`,
    `DTSTAMP:${icsDate(new Date().toISOString())}`,
    `DTSTART:${icsDate(event.start)}`,
    `DTEND:${icsDate(event.end)}`,
    `SUMMARY:${icsEscape(event.title.replace(/\n/g, ' '))}`,
    ...(event.description === undefined ? [] : [`DESCRIPTION:${icsEscape(event.description)}`]),
    ...(event.location === undefined ? [] : [`LOCATION:${icsEscape(event.location)}`]),
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : ''
  const body = existing.length === 0
    ? lines.join('\r\n')
    : existing.replace(/END:VCALENDAR\s*$/, `${lines.slice(4, -1).join('\r\n')}\r\nEND:VCALENDAR`)
  fs.writeFileSync(filePath, `${body}\r\n`, 'utf8')
}

export function writeEml(
  filePath: string,
  input: { to: string; subject: string; body: string; cc?: string },
): void {
  // RFC 2047 编码中文主题，避免部分客户端乱码。
  const subjectHeader = /[^\x20-\x7e]/.test(input.subject)
    ? `=?UTF-8?B?${Buffer.from(input.subject, 'utf8').toString('base64')}?=`
    : input.subject.replace(/[\r\n]/g, ' ')
  const lines = [
    `To: ${input.to}`,
    ...(input.cc === undefined ? [] : [`Cc: ${input.cc}`]),
    `Subject: ${subjectHeader}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    input.body,
  ]
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, lines.join('\r\n'), 'utf8')
}
