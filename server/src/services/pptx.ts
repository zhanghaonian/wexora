/**
 * PPTX 生成（零第三方依赖）。
 *
 * 复用与 officeWrite.ts 相同的 ZIP 写入器，自己拼 OOXML。内置 6 套模板
 * （深空科技 / 瑞士极简 / 商务蓝金 / 学术纸感 / 东方水墨 / 霓虹渐变）和
 * 8 种版式（cover / section / content / quote / two-col / timeline /
 * compare / closing）。
 *
 * 设计目标：不依赖 python-pptx / LibreOffice，模型一次 office_write 调用
 * 就能产出可打开、可编辑、有版式的 16:9 演示文稿。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// ------------------------------------------------------------------ ZIP

interface ZipEntry {
  name: string
  data: Buffer
}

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

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ------------------------------------------------------------------ 模板

export type PptxThemeId =
  | 'dark-tech'
  | 'minimal'
  | 'business'
  | 'academic'
  | 'ink'
  | 'gradient'
  | 'mono-red'
  | 'terracotta'
  | 'teal-coral'
  | 'violet-yellow'
export type PptxLayout =
  | 'cover'
  | 'section'
  | 'content'
  | 'quote'
  | 'two-col'
  | 'timeline'
  | 'compare'
  | 'table'
  | 'closing'

export interface PptxTheme {
  id: PptxThemeId
  name: string
  bg: string
  bg2?: string
  text: string
  muted: string
  accent: string
  accent2: string
  card: string
  cardLine: string
  font: string
}

/** 内置模板：配色参考常见免费商务 / 学术 / 国潮模板，XML 由本项目生成。 */
export const PPTX_THEMES: Record<PptxThemeId, PptxTheme> = {
  'dark-tech': {
    id: 'dark-tech',
    name: '深空科技',
    bg: '0A1024',
    text: 'E8EEFA',
    muted: '93A3C0',
    accent: '3FE0C8',
    accent2: '4C8DFF',
    card: '121A31',
    cardLine: '22304F',
    font: 'Microsoft YaHei',
  },
  minimal: {
    id: 'minimal',
    name: '瑞士极简',
    bg: 'FFFFFF',
    text: '111111',
    muted: '6B7280',
    accent: '2F6BFF',
    accent2: '111111',
    card: 'F5F7FA',
    cardLine: 'E5E7EB',
    font: 'Microsoft YaHei',
  },
  business: {
    id: 'business',
    name: '商务蓝金',
    bg: '0B2545',
    text: 'FFFFFF',
    muted: 'A9C1D9',
    accent: 'F4B942',
    accent2: '3E7BFA',
    card: '123A63',
    cardLine: '1E4F7A',
    font: 'Microsoft YaHei',
  },
  academic: {
    id: 'academic',
    name: '学术纸感',
    bg: 'FAF8F3',
    text: '1F2937',
    muted: '6B7280',
    accent: '1F4E79',
    accent2: 'C0392B',
    card: 'FFFFFF',
    cardLine: 'E7E2D8',
    font: 'Microsoft YaHei',
  },
  ink: {
    id: 'ink',
    name: '东方水墨',
    bg: 'F3EFE7',
    text: '1A1A1A',
    muted: '6B6257',
    accent: 'C0392B',
    accent2: '2C3E50',
    card: 'FFFFFF',
    cardLine: 'DCD3C4',
    font: 'Microsoft YaHei',
  },
  gradient: {
    id: 'gradient',
    name: '霓虹渐变',
    bg: '1A0B2E',
    bg2: '0B1E3A',
    text: 'F5F0FF',
    muted: 'B8A9D9',
    accent: 'FF2D95',
    accent2: '00E5FF',
    card: '2A1A45',
    cardLine: '4A2F6E',
    font: 'Microsoft YaHei',
  },
  // 以下四套参考常见免费模板的配色（SlidesCarnival / Canva / Google Slides /
  // Pitch 的公开模板），XML 仍由本项目生成，不含第三方素材。
  'mono-red': {
    id: 'mono-red',
    name: '黑白红',
    bg: 'FFFFFF',
    text: '111111',
    muted: '6B7280',
    accent: 'E11D2E',
    accent2: '111111',
    card: 'F4F4F5',
    cardLine: 'D4D4D8',
    font: 'Microsoft YaHei',
  },
  terracotta: {
    id: 'terracotta',
    name: '暖砂陶土',
    bg: 'F6F1E9',
    text: '2B2118',
    muted: '8A7A6A',
    accent: 'C0653F',
    accent2: '3E5C50',
    card: 'FFFFFF',
    cardLine: 'E4D9C8',
    font: 'Microsoft YaHei',
  },
  'teal-coral': {
    id: 'teal-coral',
    name: '青绿珊瑚',
    bg: '0E3B3E',
    text: 'F2FBF9',
    muted: '9CC7C2',
    accent: 'FF7A59',
    accent2: '3FC1B0',
    card: '124B4F',
    cardLine: '1E6266',
    font: 'Microsoft YaHei',
  },
  'violet-yellow': {
    id: 'violet-yellow',
    name: '紫黄活力',
    bg: '241245',
    text: 'F7F2FF',
    muted: 'B9A7D6',
    accent: 'FFD23F',
    accent2: '8B5CF6',
    card: '331A5C',
    cardLine: '4B2A7A',
    font: 'Microsoft YaHei',
  },
}

export interface PptxSlide {
  title: string
  subtitle?: string
  bullets?: string[]
  body?: string
  layout?: PptxLayout
  /** two-col / compare：左栏标题与要点。 */
  leftTitle?: string
  left?: string[]
  /** two-col / compare：右栏标题与要点。 */
  rightTitle?: string
  right?: string[]
  /** quote：引文与作者。 */
  quote?: string
  author?: string
  /** timeline：按顺序排列的节点文案。 */
  steps?: string[]
  /** table：表格版式。 */
  table?: { headers: string[]; rows: Array<Array<string | number>> }
}

/** 一键版式预设：模型只需给内容，版式按位置自动分配。 */
export type PptxPreset = 'training' | 'pitch' | 'report' | 'academic'

function applyPreset(slides: PptxSlide[], preset: PptxPreset | undefined): PptxSlide[] {
  if (preset === undefined) return slides
  const last = slides.length - 1
  return slides.map((slide, index) => {
    if (slide.layout !== undefined) return slide
    let layout: PptxLayout = 'content'
    if (index === 0) layout = 'cover'
    else if (index === last) layout = 'closing'
    else if (preset === 'training' && index === 1) layout = 'section'
    else if (preset === 'pitch' && index === 2) layout = 'compare'
    else if (preset === 'report' && index === 2) layout = 'two-col'
    else if (preset === 'report' && index === 3) layout = 'quote'
    else if (preset === 'academic' && index === 2) layout = 'two-col'
    else if (preset === 'academic' && index === 3) layout = 'timeline'
    return { ...slide, layout }
  })
}

// ------------------------------------------------------------------ XML 基础

const SLIDE_W = 12_192_000 // 13.333in
const SLIDE_H = 6_858_000 // 7.5in
const M = 900_000
const CONTENT_W = SLIDE_W - M * 2

interface RunOptions {
  size: number
  color: string
  font: string
  bold?: boolean
  italic?: boolean
}

function run(text: string, options: RunOptions): string {
  const bold = options.bold === true ? ' b="1"' : ''
  const italic = options.italic === true ? ' i="1"' : ''
  return (
    `<a:r><a:rPr lang="zh-CN" sz="${options.size}"${bold}${italic} dirty="0">` +
    `<a:solidFill><a:srgbClr val="${options.color}"/></a:solidFill>` +
    `<a:latin typeface="${options.font}"/><a:ea typeface="${options.font}"/>` +
    `</a:rPr><a:t>${escapeXml(text)}</a:t></a:r>`
  )
}

interface ParagraphOptions extends RunOptions {
  bullet?: boolean
  spaceBefore?: number
  align?: 'l' | 'ctr' | 'r'
}

function paragraph(text: string, options: ParagraphOptions): string {
  const bullet = options.bullet === true
    ? '<a:buFont typeface="Arial"/><a:buChar char="•"/>'
    : '<a:buNone/>'
  const marL = options.bullet === true ? ' marL="285750" indent="-285750"' : ''
  const space = options.spaceBefore === undefined ? '' : `<a:spcBef><a:spcPts val="${options.spaceBefore}"/></a:spcBef>`
  const align = options.align === undefined ? '' : ` algn="${options.align}"`
  return (
    `<a:p><a:pPr${align}${marL}><a:lnSpc><a:spcPct val="115000"/></a:lnSpc>${space}${bullet}</a:pPr>` +
    `${run(text, options)}</a:p>`
  )
}

interface BoxOptions {
  fill?: string
  line?: string
  anchor?: 't' | 'ctr' | 'b'
  radius?: boolean
  margin?: number
}

function textBox(id: number, name: string, x: number, y: number, w: number, h: number, paragraphs: string[], options: BoxOptions = {}): string {
  const fill = options.fill === undefined ? '<a:noFill/>' : `<a:solidFill><a:srgbClr val="${options.fill}"/></a:solidFill>`
  const line = options.line === undefined
    ? '<a:ln><a:noFill/></a:ln>'
    : `<a:ln w="12700"><a:solidFill><a:srgbClr val="${options.line}"/></a:solidFill></a:ln>`
  const geom = options.radius === true ? 'roundRect' : 'rect'
  const margin = options.margin === undefined ? '' : ` lIns="${options.margin}" rIns="${options.margin}" tIns="${options.margin}" bIns="${options.margin}"`
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>` +
    `<a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom>${fill}${line}</p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" anchor="${options.anchor ?? 't'}"${margin}><a:normAutofit/></a:bodyPr>` +
    `<a:lstStyle/>${paragraphs.join('')}</p:txBody></p:sp>`
  )
}

function rect(id: number, name: string, x: number, y: number, w: number, h: number, color: string, options: { radius?: boolean; line?: string } = {}): string {
  const line = options.line === undefined
    ? '<a:ln><a:noFill/></a:ln>'
    : `<a:ln w="12700"><a:solidFill><a:srgbClr val="${options.line}"/></a:solidFill></a:ln>`
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>` +
    `<a:prstGeom prst="${options.radius === true ? 'roundRect' : 'rect'}"><a:avLst/></a:prstGeom>` +
    `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>${line}</p:spPr></p:sp>`
  )
}

function line(id: number, name: string, x: number, y: number, w: number, color: string, thickness = 12_700): string {
  return rect(id, name, x, y, w, Math.max(1, thickness), color)
}

function oval(id: number, name: string, x: number, y: number, d: number, color: string, alpha?: number): string {
  const fill = alpha === undefined
    ? `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`
    : `<a:solidFill><a:srgbClr val="${color}"><a:alpha val="${Math.round(alpha * 1000)}"/></a:srgbClr></a:solidFill>`
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${d}" cy="${d}"/></a:xfrm>` +
    `<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
  )
}

function background(theme: PptxTheme): string {
  if (theme.bg2 !== undefined) {
    return (
      `<p:bg><p:bgPr><a:gradFill rotWithShape="1"><a:gsLst>` +
      `<a:gs pos="0"><a:srgbClr val="${theme.bg}"/></a:gs>` +
      `<a:gs pos="100000"><a:srgbClr val="${theme.bg2}"/></a:gs>` +
      `</a:gsLst><a:lin ang="5400000" scaled="1"/></a:gradFill><a:effectLst/></p:bgPr></p:bg>`
    )
  }
  return `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${theme.bg}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
}

function footer(theme: PptxTheme, index: number, total: number): string {
  return textBox(90, 'Footer', M, SLIDE_H - 480_000, CONTENT_W, 260_000, [
    paragraph(`WEXORA  ·  ${index + 1} / ${total}`, { size: 1000, color: theme.muted, font: theme.font }),
  ])
}

function titleBlock(theme: PptxTheme, title: string, size = 3000): string {
  return textBox(3, 'Title', M, 560_000, CONTENT_W, 1_100_000, [
    paragraph(title, { size, bold: true, color: theme.text, font: theme.font }),
  ])
}

function accentBar(theme: PptxTheme): string {
  return rect(2, 'Accent', 0, 0, SLIDE_W, 100_000, theme.accent)
}

// ------------------------------------------------------------------ 版式

function layoutCover(slide: PptxSlide, theme: PptxTheme): string[] {
  const shapes = [accentBar(theme)]
  shapes.push(oval(10, 'Glow', SLIDE_W - 2_600_000, 1_100_000, 2_100_000, theme.accent, 12))
  shapes.push(oval(11, 'Glow2', SLIDE_W - 3_600_000, 3_900_000, 1_400_000, theme.accent2, 10))
  shapes.push(textBox(3, 'Title', M, 1_650_000, CONTENT_W - 400_000, 1_700_000, [
    paragraph(slide.title, { size: 4400, bold: true, color: theme.text, font: theme.font }),
  ]))
  if (slide.subtitle !== undefined && slide.subtitle.length > 0) {
    shapes.push(textBox(4, 'Subtitle', M, 3_500_000, CONTENT_W - 400_000, 900_000, [
      paragraph(slide.subtitle, { size: 2000, color: theme.accent, font: theme.font }),
    ]))
  }
  shapes.push(line(12, 'Rule', M, 4_650_000, 2_200_000, theme.accent, 38_100))
  if (slide.body !== undefined && slide.body.length > 0) {
    shapes.push(textBox(5, 'Body', M, 4_950_000, CONTENT_W - 400_000, 900_000, [
      paragraph(slide.body, { size: 1400, color: theme.muted, font: theme.font }),
    ]))
  }
  return shapes
}

function layoutSection(slide: PptxSlide, theme: PptxTheme, index: number): string[] {
  const shapes = [accentBar(theme)]
  const number = String(index).padStart(2, '0')
  shapes.push(textBox(3, 'Number', M, 1_450_000, 2_200_000, 1_800_000, [
    paragraph(number, { size: 12000, bold: true, color: theme.accent, font: theme.font }),
  ]))
  shapes.push(textBox(4, 'Title', M + 2_400_000, 1_900_000, CONTENT_W - 2_400_000, 1_500_000, [
    paragraph(slide.title, { size: 3600, bold: true, color: theme.text, font: theme.font }),
  ]))
  if (slide.subtitle !== undefined && slide.subtitle.length > 0) {
    shapes.push(textBox(5, 'Subtitle', M + 2_400_000, 3_450_000, CONTENT_W - 2_400_000, 800_000, [
      paragraph(slide.subtitle, { size: 1600, color: theme.muted, font: theme.font }),
    ]))
  }
  shapes.push(line(6, 'Rule', M + 2_400_000, 4_500_000, 2_600_000, theme.accent2, 25_400))
  return shapes
}

function layoutContent(slide: PptxSlide, theme: PptxTheme): string[] {
  const shapes = [accentBar(theme), titleBlock(theme, slide.title)]
  shapes.push(line(4, 'Rule', M, 1_750_000, 1_600_000, theme.accent, 25_400))
  if (slide.bullets !== undefined && slide.bullets.length > 0) {
    shapes.push(textBox(5, 'Bullets', M, 2_100_000, CONTENT_W, SLIDE_H - 2_800_000, [
      ...slide.bullets.map((item) =>
        paragraph(item, { size: 1800, color: theme.text, font: theme.font, bullet: true, spaceBefore: 700 }),
      ),
    ]))
  }
  if (slide.body !== undefined && slide.body.length > 0) {
    const lines = slide.body.split(/\r?\n/).filter((item) => item.trim().length > 0)
    shapes.push(textBox(6, 'Body', M, 2_100_000, CONTENT_W, SLIDE_H - 2_800_000, [
      ...lines.map((item) => paragraph(item, { size: 1800, color: theme.text, font: theme.font, spaceBefore: 400 })),
    ]))
  }
  return shapes
}

function layoutQuote(slide: PptxSlide, theme: PptxTheme): string[] {
  const shapes = [accentBar(theme)]
  shapes.push(textBox(3, 'Mark', M, 900_000, 1_200_000, 1_200_000, [
    paragraph('“', { size: 7200, bold: true, color: theme.accent, font: theme.font }),
  ]))
  shapes.push(textBox(4, 'Quote', M, 2_100_000, CONTENT_W, 2_600_000, [
    paragraph(slide.quote ?? slide.title, { size: 2600, italic: true, color: theme.text, font: theme.font }),
  ]))
  if (slide.author !== undefined && slide.author.length > 0) {
    shapes.push(textBox(5, 'Author', M, 5_100_000, CONTENT_W, 500_000, [
      paragraph(`— ${slide.author}`, { size: 1400, color: theme.muted, font: theme.font }),
    ]))
  }
  return shapes
}

function twoCards(slide: PptxSlide, theme: PptxTheme, vs: boolean): string[] {
  const gap = vs ? 700_000 : 360_000
  const cardW = Math.floor((CONTENT_W - gap) / 2)
  const leftX = M
  const rightX = M + cardW + gap
  const top = 2_000_000
  const height = SLIDE_H - top - 700_000
  const shapes = [accentBar(theme), titleBlock(theme, slide.title)]
  const card = (id: number, x: number, heading: string | undefined, items: string[] | undefined, accent: string): string => {
    const shapes: string[] = [
      rect(id, `Card${id}`, x, top, cardW, height, theme.card, { radius: true, line: theme.cardLine }),
      rect(id + 1, `CardAccent${id}`, x, top, cardW, 80_000, accent),
    ]
    if (heading !== undefined && heading.length > 0) {
      shapes.push(textBox(id + 2, `CardTitle${id}`, x + 320_000, top + 300_000, cardW - 640_000, 600_000, [
        paragraph(heading, { size: 1800, bold: true, color: accent, font: theme.font }),
      ]))
    }
    const list = items ?? []
    if (list.length > 0) {
      shapes.push(textBox(id + 3, `CardBody${id}`, x + 320_000, top + 1_050_000, cardW - 640_000, height - 1_300_000, [
        ...list.map((item) => paragraph(item, { size: 1500, color: theme.text, font: theme.font, bullet: true, spaceBefore: 500 })),
      ]))
    }
    return shapes.join('')
  }
  shapes.push(card(10, leftX, slide.leftTitle, slide.left, theme.accent))
  shapes.push(card(20, rightX, slide.rightTitle, slide.right, theme.accent2))
  if (vs) {
    shapes.push(oval(30, 'VS', M + cardW + gap / 2 - 300_000, top + height / 2 - 300_000, 600_000, theme.bg))
    shapes.push(textBox(31, 'VSText', M + cardW + gap / 2 - 300_000, top + height / 2 - 180_000, 600_000, 360_000, [
      paragraph('VS', { size: 1400, bold: true, color: theme.accent, font: theme.font, align: 'ctr' }),
    ]))
  }
  return shapes
}

function layoutTimeline(slide: PptxSlide, theme: PptxTheme): string[] {
  const steps = slide.steps ?? slide.bullets ?? []
  const shapes = [accentBar(theme), titleBlock(theme, slide.title)]
  const y = 3_300_000
  shapes.push(line(10, 'Axis', M + 200_000, y, CONTENT_W - 400_000, theme.cardLine, 19_050))
  const count = Math.max(1, steps.length)
  const stepW = Math.floor((CONTENT_W - 400_000) / count)
  steps.forEach((step, index) => {
    const cx = M + 200_000 + stepW * index + stepW / 2
    shapes.push(oval(20 + index, `Dot${index}`, cx - 120_000, y - 120_000, 240_000, index === 0 ? theme.accent : theme.accent2))
    shapes.push(textBox(40 + index, `Step${index}`, cx - stepW / 2 + 40_000, y + 320_000, stepW - 80_000, 1_600_000, [
      paragraph(step, { size: 1300, color: theme.text, font: theme.font, align: 'ctr' }),
    ]))
  })
  return shapes
}

function layoutTable(slide: PptxSlide, theme: PptxTheme): string[] {
  const headers = slide.table?.headers ?? []
  const rows = slide.table?.rows ?? []
  const columns = Math.max(1, headers.length, ...rows.map((row) => row.length))
  const left = 700_000
  const top = 1_700_000
  const width = SLIDE_W - left * 2
  const rowHeight = 420_000
  const columnWidth = Math.floor(width / columns)
  const cell = (value: string | number, rowIndex: number, columnIndex: number, header: boolean): string => {
    const x = left + columnIndex * columnWidth
    const y = top + rowIndex * rowHeight
    const fill = header ? theme.accent : rowIndex % 2 === 0 ? theme.card : theme.bg
    const color = header ? theme.bg : theme.text
    return (
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="l"/>` +
      run(String(value ?? ''), { size: header ? 1300 : 1200, bold: header, color, font: theme.font }) +
      `</a:p></a:txBody><a:tcPr marL="90000" marR="90000" marT="45000" marB="45000" anchor="ctr">` +
      `<a:lnL w="9525"><a:solidFill><a:srgbClr val="${theme.cardLine}"/></a:solidFill></a:lnL>` +
      `<a:lnR w="9525"><a:solidFill><a:srgbClr val="${theme.cardLine}"/></a:solidFill></a:lnR>` +
      `<a:lnT w="9525"><a:solidFill><a:srgbClr val="${theme.cardLine}"/></a:solidFill></a:lnT>` +
      `<a:lnB w="9525"><a:solidFill><a:srgbClr val="${theme.cardLine}"/></a:solidFill></a:lnB>` +
      `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr></a:tc>`
    )
  }
  const tableRows = [
    `<a:tr h="${rowHeight}">${Array.from({ length: columns }, (_, index) => cell(headers[index] ?? '', 0, index, true)).join('')}</a:tr>`,
    ...rows.map((row, rowIndex) =>
      `<a:tr h="${rowHeight}">${Array.from({ length: columns }, (_, columnIndex) => cell(row[columnIndex] ?? '', rowIndex + 1, columnIndex, false)).join('')}</a:tr>`,
    ),
  ].join('')
  const table =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="20" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${left}" y="${top}"/><a:ext cx="${width}" cy="${rowHeight * (rows.length + 1)}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${Array.from({ length: columns }, () => `<a:gridCol w="${columnWidth}"/>`).join('')}</a:tblGrid>${tableRows}</a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`
  return [accentBar(theme), titleBlock(theme, slide.title), table]
}

function layoutClosing(slide: PptxSlide, theme: PptxTheme): string[] {
  const shapes = [accentBar(theme)]
  shapes.push(oval(10, 'Glow', SLIDE_W - 3_000_000, 1_200_000, 2_400_000, theme.accent, 10))
  shapes.push(textBox(3, 'Title', M, 2_200_000, CONTENT_W, 1_600_000, [
    paragraph(slide.title, { size: 4000, bold: true, color: theme.text, font: theme.font, align: 'ctr' }),
  ]))
  if (slide.subtitle !== undefined && slide.subtitle.length > 0) {
    shapes.push(textBox(4, 'Subtitle', M, 3_900_000, CONTENT_W, 800_000, [
      paragraph(slide.subtitle, { size: 1800, color: theme.accent, font: theme.font, align: 'ctr' }),
    ]))
  }
  return shapes
}

function slideShapes(slide: PptxSlide, index: number, total: number, theme: PptxTheme): string[] {
  const layout: PptxLayout = slide.layout ?? (index === 0 ? 'cover' : 'content')
  let shapes: string[]
  switch (layout) {
    case 'cover':
      shapes = layoutCover(slide, theme)
      break
    case 'section':
      shapes = layoutSection(slide, theme, index)
      break
    case 'quote':
      shapes = layoutQuote(slide, theme)
      break
    case 'two-col':
      shapes = twoCards(slide, theme, false)
      break
    case 'compare':
      shapes = twoCards(slide, theme, true)
      break
    case 'timeline':
      shapes = layoutTimeline(slide, theme)
      break
    case 'table':
      shapes = layoutTable(slide, theme)
      break
    case 'closing':
      shapes = layoutClosing(slide, theme)
      break
    default:
      shapes = layoutContent(slide, theme)
      break
  }
  if (layout !== 'cover' && layout !== 'closing') shapes.push(footer(theme, index, total))
  return shapes
}

function slideXml(slide: PptxSlide, index: number, total: number, theme: PptxTheme): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld>${background(theme)}<p:spTree>` +
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    slideShapes(slide, index, total, theme).join('') +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  )
}

// ------------------------------------------------------------------ 主题 XML

function themeXml(theme: PptxTheme): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n` +
    `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${theme.name}">` +
    `<a:themeElements>` +
    `<a:clrScheme name="${theme.name}">` +
    `<a:dk1><a:srgbClr val="${theme.bg}"/></a:dk1><a:lt1><a:srgbClr val="${theme.text}"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="${theme.card}"/></a:dk2><a:lt2><a:srgbClr val="${theme.muted}"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="${theme.accent}"/></a:accent1>` +
    `<a:accent2><a:srgbClr val="${theme.accent2}"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="${theme.accent}"/></a:accent3>` +
    `<a:accent4><a:srgbClr val="${theme.accent2}"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="${theme.accent}"/></a:accent5>` +
    `<a:accent6><a:srgbClr val="${theme.accent2}"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="${theme.accent}"/></a:hlink>` +
    `<a:folHlink><a:srgbClr val="${theme.accent2}"/></a:folHlink>` +
    `</a:clrScheme>` +
    `<a:fontScheme name="${theme.name}">` +
    `<a:majorFont><a:latin typeface="${theme.font}"/><a:ea typeface="${theme.font}"/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="${theme.font}"/><a:ea typeface="${theme.font}"/><a:cs typeface=""/></a:minorFont>` +
    `</a:fontScheme>` +
    `<a:fmtScheme name="${theme.name}">` +
    `<a:fillStyleLst>` +
    `<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>` +
    `<a:solidFill><a:schemeClr val="accent2"/></a:solidFill>` +
    `<a:solidFill><a:schemeClr val="accent3"/></a:solidFill>` +
    `</a:fillStyleLst>` +
    `<a:lnStyleLst>` +
    `<a:ln w="9525"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:ln>` +
    `<a:ln w="19050"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:ln>` +
    `<a:ln w="28575"><a:solidFill><a:schemeClr val="accent3"/></a:solidFill></a:ln>` +
    `</a:lnStyleLst>` +
    `<a:effectStyleLst>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle>` +
    `<a:effectStyle><a:effectLst/></a:effectStyle>` +
    `</a:effectStyleLst>` +
    `<a:bgFillStyleLst>` +
    `<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>` +
    `<a:solidFill><a:schemeClr val="bg2"/></a:solidFill>` +
    `<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>` +
    `</a:bgFillStyleLst>` +
    `</a:fmtScheme>` +
    `</a:themeElements></a:theme>`
  )
}

// ------------------------------------------------------------------ 写出

export function writePptx(
  filePath: string,
  slides: PptxSlide[],
  themeId: PptxThemeId = 'dark-tech',
  preset?: PptxPreset,
): void {
  if (slides.length === 0) throw new Error('slides 不能为空')
  const theme = PPTX_THEMES[themeId] ?? PPTX_THEMES['dark-tech']
  const laidOut = applyPreset(slides, preset)
  const slideIds = laidOut.map((_, index) => index + 1)
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
${slideIds.map((id) => `<Override PartName="/ppt/slides/slide${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('\n')}
</Types>`
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  const presentation = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
<p:sldIdLst>${slideIds.map((id, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join('')}</p:sldIdLst>
<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/>
<p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`
  const presentationRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
${slideIds.map((id, index) => `<Relationship Id="rId${index + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${id}.xml"/>`).join('\n')}
<Relationship Id="rId${slideIds.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>
</Relationships>`
  const master = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" preserve="1">
<p:cSld>${background(theme)}<p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>
<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
<p:sldLayoutIdLst><p:sldLayoutId id="2147483650" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`
  const masterRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>
</Relationships>`
  const layout = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">
<p:cSld name="Blank"><p:spTree>
<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
</p:spTree></p:cSld>
<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`
  const layoutRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'ppt/presentation.xml', data: Buffer.from(presentation, 'utf8') },
    { name: 'ppt/_rels/presentation.xml.rels', data: Buffer.from(presentationRels, 'utf8') },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: Buffer.from(master, 'utf8') },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: Buffer.from(masterRels, 'utf8') },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: Buffer.from(layout, 'utf8') },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: Buffer.from(layoutRels, 'utf8') },
    { name: 'ppt/theme/theme1.xml', data: Buffer.from(themeXml(theme), 'utf8') },
  ]
  laidOut.forEach((slide, index) => {
    const id = index + 1
    entries.push({ name: `ppt/slides/slide${id}.xml`, data: Buffer.from(slideXml(slide, index, laidOut.length, theme), 'utf8') })
    entries.push({
      name: `ppt/slides/_rels/slide${id}.xml.rels`,
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
        'utf8',
      ),
    })
  })
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, writeZip(entries))
}




