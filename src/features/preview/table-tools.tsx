/**
 * 共享可排序 / 可分页 / 可导出表格组件（P2-4）。
 *
 * 复用位置：
 *   - 右栏 CSV / TSV 预览（首行作 <th> 表头，支持 2000 行分页而非硬截断）；
 *   - 右栏 XLSX Sheet 预览（合成列表头，所有数据行均可排序/导出）；
 *   - 对话内 GFM 表格增强（挂在原 table 前的 Portal 容器里）。
 */
import { useT } from '../i18n-bridge'
import { WEXORA_PREVIEW_NS } from './locales'
import React from 'react'
import { columnLetter, compareTableValues, normalizeCell, toCsv, toMarkdownTable, type RawCell } from './table-format'

export function downloadTextFile(fileName: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  window.setTimeout(() => {
    anchor.remove()
    URL.revokeObjectURL(url)
  }, 500)
}

export async function writeTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 降级 execCommand */
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

type SortState = { col: number; dir: 'asc' | 'desc' } | null

export interface SortableTableProps {
  rows: Array<Array<RawCell>>
  /** true 时第一行作为表头（CSV / GFM），false 时用合成列名（A/B/C）并保留所有行。 */
  headerFirst?: boolean
  /** 初始是否启用「首行为表头」（Excel 默认 false，可手动切换）。 */
  allowHeaderToggle?: boolean
  initialPageSize?: number
  compact?: boolean
  exportName?: string
}

export function SortableTable(props: SortableTableProps): React.JSX.Element {
  const tUi = useT(WEXORA_PREVIEW_NS);
  const {
    rows,
    headerFirst: initialHeaderFirst = true,
    allowHeaderToggle = false,
    initialPageSize = 2000,
    compact = false,
    exportName = 'table',
  } = props

  const [headerFirst, setHeaderFirst] = React.useState(initialHeaderFirst)
  const [sort, setSort] = React.useState<SortState>(null)
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState(initialPageSize)
  const [notice, setNotice] = React.useState('')
  const timerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => setHeaderFirst(initialHeaderFirst), [initialHeaderFirst])
  React.useEffect(() => {
    setSort(null)
    setPage(1)
  }, [rows])

  React.useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const colCount = React.useMemo(
    () => Math.max(1, ...rows.map((row) => row.length)),
    [rows],
  )

  const { header, body } = React.useMemo(() => {
    if (rows.length === 0) return { header: [] as string[], body: [] as Array<Array<RawCell>> }
    if (headerFirst) {
      const head = Array.from({ length: colCount }, (_, i) => normalizeCell(rows[0]?.[i]) || `列 ${i + 1}`)
      return { header: head, body: rows.slice(1).map((r) => Array.from({ length: colCount }, (_, i) => r[i])) }
    }
    const head = Array.from({ length: colCount }, (_, i) => `列 ${columnLetter(i)}`)
    return { header: head, body: rows.map((r) => Array.from({ length: colCount }, (_, i) => r[i])) }
  }, [rows, headerFirst, colCount])

  const sortedBody = React.useMemo(() => {
    if (sort === null) return body
    const indexed = body.map((row, index) => ({ row, index }))
    indexed.sort((a, b) => {
      const cmp = compareTableValues(a.row[sort.col], b.row[sort.col])
      if (cmp !== 0) return sort.dir === 'asc' ? cmp : -cmp
      return a.index - b.index
    })
    return indexed.map((item) => item.row)
  }, [body, sort])

  const totalPages = Math.max(1, Math.ceil(sortedBody.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const pageRows = sortedBody.slice((safePage - 1) * pageSize, safePage * pageSize)

  const flash = (text: string): void => {
    setNotice(text)
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => setNotice(''), 1800)
  }

  const copy = async (kind: 'csv' | 'md'): Promise<void> => {
    const csvRows = headerFirst ? [header, ...sortedBody] : [header, ...sortedBody]
    const text = kind === 'csv' ? toCsv(csvRows) : toMarkdownTable(header, sortedBody)
    const ok = await writeTextToClipboard(text)
    flash(ok ? (kind === 'csv' ? '已复制 CSV' : '已复制 Markdown') : '复制失败')
  }

  const toggleSort = (col: number): void => {
    setPage(1)
    setSort((prev) => {
      if (prev === null || prev.col !== col) return { col, dir: 'asc' }
      if (prev.dir === 'asc') return { col, dir: 'desc' }
      return null
    })
  }

  const stop = (e: React.SyntheticEvent): void => e.stopPropagation()

  return (
    <div className="wx-dtable" data-compact={compact || undefined} onClick={stop}>
      <div className="wx-dtable-bar">
        <span className="wx-dtable-info">
          {body.length} {tUi('rows')}{' '}{colCount} {tUi('columns')}</span>
        {allowHeaderToggle && (
          <button
            type="button"
            className="wx-dtable-btn"
            onClick={() => {
              setHeaderFirst((v) => !v)
              setPage(1)
            }}
          >
            {headerFirst ? tUi('removeHeaderRow') : tUi('useFirstRowAsHeader')}
          </button>
        )}
        {sort !== null && (
          <button type="button" className="wx-dtable-btn" onClick={() => setSort(null)}>
            {tUi('clearSort')}</button>
        )}
        <span className="wx-dtable-spacer" />
        <button type="button" className="wx-dtable-btn" onClick={() => void copy('csv')}>
          {tUi('copyCsv')}</button>
        <button type="button" className="wx-dtable-btn" onClick={() => void copy('md')}>
          {tUi('copyMarkdown')}</button>
        <button
          type="button"
          className="wx-dtable-btn"
          onClick={() =>
            downloadTextFile(`${exportName}.csv`, toCsv([header, ...sortedBody], true), 'text/csv')
          }
        >
          {tUi('exportCsv')}</button>
        {notice.length > 0 && <span className="wx-dtable-notice">{notice}</span>}
      </div>

      <div className="wx-dtable-scroll">
        <table className="wx-dtable-table">
          <thead>
            <tr>
              {header.map((label, col) => (
                <th
                  key={col}
                  className="wx-dtable-th"
                  onClick={() => toggleSort(col)}
                  title={tUi('clickToCycleAscendingDescending')}
                >
                  <span>{label}</span>
                  <span className="wx-dtable-sorticon" aria-hidden="true">
                    {sort?.col === col ? (sort.dir === 'asc' ? '▲' : '▼') : '⇅'}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, col) => (
                  <td key={col} className="wx-dtable-td">
                    {normalizeCell(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {sortedBody.length > 0 && (!compact || totalPages > 1) && (
        <div className="wx-dtable-pager">
          <span>
            {tUi('line')}{' '}{safePage} / {totalPages} {tUi('page')}</span>
          <button type="button" className="wx-dtable-btn" disabled={safePage <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            {tUi('previous')}</button>
          <button
            type="button"
            className="wx-dtable-btn"
            disabled={safePage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
          >
            {tUi('next')}</button>
          <label className="wx-dtable-pagesize">
            {tUi('perPage')}<select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value) || initialPageSize)
                setPage(1)
              }}
            >
              {Array.from(new Set([50, 200, 500, 1000, initialPageSize])).sort((a, b) => a - b).map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
            {tUi('rows2')}</label>
        </div>
      )}
    </div>
  )
}
