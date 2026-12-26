/**
 * XLSX 写入器（零第三方依赖）。
 *
 * 支持：多工作表、表头样式、自动列宽、冻结首行/多行、公式（`=` 字符串或 { formula } 对象）、
 * 数字 / 货币 / 百分比 / 日期格式、布尔值、自动筛选、合并单元格、主题色标签与合计行高亮。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

interface ZipEntry {
  name: string
  data: Buffer
}

const CRC_TABLE = (() => {
  const table = new Array<number>(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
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
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export type XlsxColumnFormat = 'text' | 'number' | 'int' | 'currency' | 'percent' | 'date'

export interface XlsxFormulaCell {
  formula: string
  value?: string | number
  format?: XlsxColumnFormat
}

export type XlsxCellValue = string | number | boolean | null | undefined | XlsxFormulaCell

export interface XlsxSheet {
  name: string
  headers?: string[]
  rows: Array<Array<XlsxCellValue>>
  /** 列宽（字符数），未给足全部列时其余列按内容自动估算。 */
  widths?: number[]
  /** 是否冻结表头行（默认 true；同时冻结标题行，如 title 存在则冻结到表头）。 */
  freezeHeader?: boolean
  /** 每列数字格式（对应列下标，表头不占数据列下标）。 */
  columnFormats?: XlsxColumnFormat[]
  /** 是否启用表头自动筛选（默认 true，当有表头时）。 */
  autoFilter?: boolean
  /** 表格顶部合并标题（存在时表头下移到第 2 行）。 */
  title?: string
  /** 工作表标签颜色（RRGGBB 或 AARRGGBB）。 */
  tabColor?: string
  /** 额外合并区域，例如 ['B2:C2']。 */
  merges?: string[]
}

function columnName(index: number): string {
  let value = index + 1
  let name = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

// 样式索引：
// 0 默认；1 表头；2 大标题；3 正文文本；4 两位小数；5 整数；6 货币；7 百分比；8 日期；
// 9 合计文本；10 合计数值；11 居中正文。
function formatStyleIndex(format: XlsxColumnFormat | undefined, boldRow: boolean): number {
  if (format === 'currency') return 6
  if (format === 'percent') return 7
  if (format === 'date') return 8
  if (format === 'int') return 5
  if (format === 'number') return 4
  return boldRow ? 9 : 3
}

function cellXml(
  value: XlsxCellValue,
  reference: string,
  style: number,
  defaultFormat?: XlsxColumnFormat,
): string {
  const effectiveStyle = ((): number => {
    if (value !== null && typeof value === 'object' && 'formula' in value) {
      if (value.format !== undefined) return formatStyleIndex(value.format, false)
      if (defaultFormat !== undefined) return formatStyleIndex(defaultFormat, false)
      return style === 3 || style === 9 ? 4 : style
    }
    return style
  })()

  if (value !== null && typeof value === 'object' && 'formula' in value) {
    const formula = String(value.formula ?? '').replace(/^=/, '').trim().slice(0, 8192)
    const cached =
      value.value === undefined
        ? ''
        : typeof value.value === 'number' && Number.isFinite(value.value)
          ? `<v>${value.value}</v>`
          : `<v>${escapeXml(String(value.value))}</v>`
    return `<c r="${reference}" s="${effectiveStyle}"><f>${escapeXml(formula)}</f>${cached}</c>`
  }
  if (typeof value === 'string' && value.startsWith('=') && value.length > 1) {
    const formula = value.slice(1).trim().slice(0, 8192)
    return `<c r="${reference}" s="${style === 3 || style === 9 ? 4 : effectiveStyle}"><f>${escapeXml(formula)}</f></c>`
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${reference}" s="${effectiveStyle}"><v>${value}</v></c>`
  }
  if (typeof value === 'boolean') {
    return `<c r="${reference}" s="${effectiveStyle}" t="b"><v>${value ? 1 : 0}</v></c>`
  }
  const text = escapeXml(value === null || value === undefined ? '' : String(value))
  return `<c r="${reference}" s="${effectiveStyle}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`
}

function displayWidth(value: unknown): number {
  if (value === null || value === undefined) return 0
  const text = typeof value === 'object' && 'formula' in (value as object)
    ? String((value as XlsxFormulaCell).value ?? (value as XlsxFormulaCell).formula)
    : String(value)
  let width = 0
  for (const ch of text) width += ch.charCodeAt(0) > 255 ? 2 : 1
  return Math.min(60, width)
}

function safeSheetName(raw: string, used: Set<string>, index: number): string {
  const cleaned = raw.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 28) || `Sheet${index + 1}`
  let candidate = cleaned
  let suffix = 2
  while (used.has(candidate.toLowerCase())) {
    candidate = `${cleaned.slice(0, 25)} (${suffix})`
    suffix += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

function sheetXml(sheet: XlsxSheet, usedNames: Set<string>, index: number): { xml: string; name: string } {
  const name = safeSheetName(sheet.name, usedNames, index)
  const headers = (sheet.headers ?? []).map((h) => String(h ?? ''))
  const columns = Math.max(1, headers.length, ...sheet.rows.map((row) => row.length), ...(sheet.merges ?? []).map((m) => {
    const match = /^([A-Z]+)\d+:\$?([A-Z]+)\d+$/.exec(m)
    if (!match) return 1
    const toIdx = (letters: string): number => letters.split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0)
    return toIdx(match[2]!)
  }))
  const widths = Array.from({ length: columns }, (_, colIndex) => {
    const given = sheet.widths?.[colIndex]
    if (typeof given === 'number' && Number.isFinite(given) && given >= 4) return Math.min(80, given)
    const headerW = headers[colIndex] !== undefined ? displayWidth(headers[colIndex]) + 4 : 0
    const maxDataW = sheet.rows.reduce((max, row) => Math.max(max, displayWidth(row[colIndex]) + 3), 0)
    return Math.max(10, Math.min(44, Math.max(headerW, maxDataW)))
  })
  const cols = widths.map((width, colIndex) => `<col min="${colIndex + 1}" max="${colIndex + 1}" width="${width}" customWidth="1"/>`).join('')

  const rowsXml: string[] = []
  const headerRowNumber = sheet.title !== undefined && sheet.title.trim() !== '' ? 2 : 1
  if (headerRowNumber === 2) {
    const endCol = columnName(Math.max(0, columns - 1))
    rowsXml.push(
      `<row r="1" ht="32" customHeight="1">${Array.from({ length: columns }, (_, colIndex) =>
        colIndex === 0 ? cellXml(sheet.title, `A1`, 2) : `<c r="${columnName(colIndex)}1" s="2"/>`,
      ).join('')}</row>`,
    )
    void endCol
  }
  if (headers.length > 0) {
    rowsXml.push(
      `<row r="${headerRowNumber}" ht="26" customHeight="1">${headers.map((value, colIndex) => cellXml(value, `${columnName(colIndex)}${headerRowNumber}`, 1)).join('')}</row>`,
    )
  }
  sheet.rows.forEach((row, rowIndex) => {
    const rowNumber = rowIndex + headerRowNumber + (headers.length > 0 ? 1 : 0)
    const firstCell = String(row[0] ?? '')
    const boldRow = /^(?:合计|总计|小计|total|sum)$/i.test(firstCell.trim())
    const cells = Array.from({ length: columns }, (_, colIndex) => {
      const value = colIndex < row.length ? row[colIndex] : undefined
      const format = sheet.columnFormats?.[colIndex]
      return cellXml(value, `${columnName(colIndex)}${rowNumber}`, formatStyleIndex(format, boldRow), format)
    }).join('')
    rowsXml.push(`<row r="${rowNumber}">${cells}</row>`)
  })

  const lastRow = Math.max(headerRowNumber, sheet.rows.length + headerRowNumber + (headers.length > 0 ? 0 : -1))
  const lastCol = columnName(columns - 1)
  const freezeRowCount = sheet.freezeHeader === false ? 0 : headers.length > 0 ? (headerRowNumber === 2 ? 2 : 1) : 0
  const pane = freezeRowCount > 0
    ? `<pane ySplit="${freezeRowCount}" topLeftCell="A${freezeRowCount + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${freezeRowCount + 1}" sqref="A${freezeRowCount + 1}"/>`
    : ''
  const autoFilter =
    sheet.autoFilter !== false && headers.length > 0
      ? `<autoFilter ref="A${headerRowNumber}:${lastCol}${Math.max(headerRowNumber, lastRow)}"/>`
      : ''
  const mergeRefs = [...(sheet.merges ?? []).filter((m) => /^[A-Z]+\d+:[A-Z]+\d+$/.test(m))]
  if (headerRowNumber === 2) mergeRefs.unshift(`A1:${lastCol}1`)
  const merges = mergeRefs.length > 0 ? `<mergeCells count="${mergeRefs.length}">${mergeRefs.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>` : ''
  const tabColor = sheet.tabColor !== undefined && /^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(sheet.tabColor)
    ? `<sheetPr><tabColor rgb="${sheet.tabColor.length === 6 ? `FF${sheet.tabColor}` : sheet.tabColor}"/></sheetPr>`
    : ''
  const dimension = `<dimension ref="A1:${lastCol}${Math.max(1, lastRow)}"/>`

  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${tabColor}${dimension}<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="21"/>
<cols>${cols}</cols>
<sheetData>${rowsXml.join('')}</sheetData>
${autoFilter}${merges}
<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>
<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>
</worksheet>`
  return { xml, name }
}

function stylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="4"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="¥#,##0.00"/><numFmt numFmtId="166" formatCode="0.0%"/><numFmt numFmtId="167" formatCode="yyyy-mm-dd"/></numFmts>
<fonts count="4">
<font><sz val="11"/><name val="Microsoft YaHei"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/><family val="2"/></font>
<font><b/><sz val="16"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/><family val="2"/></font>
<font><b/><sz val="11"/><color rgb="FF1F2937"/><name val="Microsoft YaHei"/><family val="2"/></font>
</fonts>
<fills count="5">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF2F6BFF"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5FF"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left style="thin"><color rgb="FFD8DFEB"/></left><right style="thin"><color rgb="FFD8DFEB"/></right><top style="thin"><color rgb="FFD8DFEB"/></top><bottom style="thin"><color rgb="FFD8DFEB"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="12">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
<xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center" indent="1"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="3" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="166" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="167" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
<xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"><alignment vertical="center"/></xf>
<xf numFmtId="164" fontId="3" fillId="4" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"><alignment horizontal="right" vertical="center"/></xf>
<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`
}

export function writeXlsx(filePath: string, sheets: XlsxSheet[]): void {
  if (sheets.length === 0) throw new Error('sheets 不能为空')
  const usedNames = new Set<string>()
  const rendered = sheets.map((sheet, index) => sheetXml(sheet, usedNames, index))
  const sheetIds = rendered.map((_, index) => index + 1)
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheetIds.map((id) => `<Override PartName="/xl/worksheets/sheet${id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n')}
</Types>`
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${rendered.map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')}</sheets>
<calcPr calcId="191029" fullCalcOnLoad="1" forceFullCalc="1"/>
</workbook>`
  const workbookRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('\n')}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml(), 'utf8') },
  ]
  rendered.forEach((sheet, index) => {
    entries.push({ name: `xl/worksheets/sheet${index + 1}.xml`, data: Buffer.from(sheet.xml, 'utf8') })
  })
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, writeZip(entries))
}
