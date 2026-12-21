/**
 * Office 文档预览（DOCX / XLSX / XLS / PPTX）。
 *
 * 全部走 `workspaceFiles.readBytes` 取完整字节，在浏览器本地解析：
 *   - DOCX → docx-preview（懒加载）
 *   - PPTX → pptx-preview（懒加载）
 *   - XLSX / XLS → ExcelJS（懒加载）渲染成表格
 * 第三方库按需动态 import，不进首屏包。
 */

import React, { useEffect, useRef, useState } from 'react'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { callPreviewRpc } from './rpc'

interface BytesResult {
  path: string
  base64: string
  size: number
  mime: string
}

async function readBytes(path: string, sessionId: string | undefined, signal?: AbortSignal): Promise<BytesResult> {
  return callPreviewRpc<BytesResult>('workspaceFiles.readBytes', { sessionId, path }, signal)
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export interface OfficePreviewProps {
  path: string
  sessionId?: string
  /** 已解析的 MIME / 扩展名由父组件给定。 */
  ext: string
}

export function OfficePreview({ path, sessionId, ext }: OfficePreviewProps): React.JSX.Element {
  if (ext === 'docx' || ext === 'doc') return <DocxPreview path={path} sessionId={sessionId} />
  if (ext === 'pptx' || ext === 'ppt') return <PptxPreview path={path} sessionId={sessionId} />
  if (ext === 'xlsx' || ext === 'xls') return <ExcelPreview path={path} sessionId={sessionId} />
  return <div style={loadingStyle}>不支持的办公格式</div>
}

function DocxPreview({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    void (async () => {
      try {
        const data = await readBytes(path, sessionId, abort.signal)
        const bytes = base64ToBytes(data.base64)
        const docx = await import('docx-preview')
        const host = hostRef.current
        if (host === null) return
        host.innerHTML = ''
        const timeout = new Promise<never>((_, reject) => {
          window.setTimeout(() => reject(new Error('解析超时')), 15_000)
        })
        const options = { className: 'wx-docx', breakPages: true }
        const doc = await Promise.race([docx.parseAsync(bytes, options), timeout])
        const nodes = await Promise.race([docx.renderDocument(doc, options), timeout])
        host.innerHTML = ''
        for (const node of nodes) host.appendChild(node as Node)
        if (alive) setLoading(false)
      } catch (err) {
        if (alive) {
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      }
    })()
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId])

  return (
    <div style={officeHostStyle}>
      <style>{`.wx-docx-wrapper{background:#fff;color:#111;}`}</style>
      <div ref={hostRef} style={{ width: '100%', height: '100%', overflow: 'auto' }} />
      {loading && (
        <div style={officeOverlayStyle}>
          <Loading label="正在解析 Word 文档…" />
        </div>
      )}
      {error !== null && (
        <div style={officeOverlayStyle}>
          <Failed error={error} />
        </div>
      )}
    </div>
  )
}

function PptxPreview({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    void (async () => {
      try {
        const data = await readBytes(path, sessionId, abort.signal)
        const bytes = base64ToBytes(data.base64)
        const { init } = await import('pptx-preview')
        const host = hostRef.current
        if (host === null) return
        host.innerHTML = ''
        const width = Math.max(320, host.clientWidth || 720)
        const height = Math.max(240, host.clientHeight || 480)
        const viewer = init(host, { width, height })
        await viewer.preview(bytes.buffer.slice(0))
        if (alive) setLoading(false)
      } catch (err) {
        if (alive) {
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      }
    })()
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId])

  return (
    <div style={officeHostStyle}>
      <div ref={hostRef} style={{ width: '100%', height: '100%', overflow: 'hidden' }} />
      {loading && (
        <div style={officeOverlayStyle}>
          <Loading label="正在解析演示文稿…" />
        </div>
      )}
      {error !== null && (
        <div style={officeOverlayStyle}>
          <Failed error={error} />
        </div>
      )}
    </div>
  )
}

interface SheetData {
  name: string
  rows: string[][]
  truncated: boolean
}

const EXCEL_MAX_ROWS = 500

function ExcelPreview({ path, sessionId }: { path: string; sessionId?: string }): React.JSX.Element {
  const [sheets, setSheets] = useState<SheetData[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [active, setActive] = useState(0)

  useEffect(() => {
    let alive = true
    const abort = new AbortController()
    void (async () => {
      try {
        const data = await readBytes(path, sessionId, abort.signal)
        const bytes = base64ToBytes(data.base64)
        const ExcelJS = (await import('exceljs')).default
        const workbook = new ExcelJS.Workbook()
        await workbook.xlsx.load(bytes.buffer.slice(0) as ArrayBuffer)
        const result: SheetData[] = []
        workbook.eachSheet((sheet) => {
          const rows: string[][] = []
          let truncated = false
          const maxRow = Math.min(sheet.rowCount, EXCEL_MAX_ROWS)
          for (let r = 1; r <= maxRow; r += 1) {
            const row = sheet.getRow(r)
            const values: string[] = []
            const columnCount = Math.min(sheet.columnCount, 64)
            for (let c = 1; c <= columnCount; c += 1) {
              const cell = row.getCell(c)
              const text = cell.text
              values.push(text.length > 200 ? text.slice(0, 200) : text)
            }
            rows.push(values)
          }
          if (sheet.rowCount > maxRow) truncated = true
          result.push({ name: sheet.name ?? `Sheet${result.length + 1}`, rows, truncated })
        })
        if (!alive) return
        setSheets(result)
        setActive(0)
      } catch (err) {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      }
    })()
    return () => {
      alive = false
      abort.abort()
    }
  }, [path, sessionId])

  if (error !== null) return <Failed error={error} />
  if (sheets === null) return <Loading label="正在解析表格…" />
  if (sheets.length === 0) return <Failed error="工作簿里没有工作表" />
  const sheet = sheets[Math.min(active, sheets.length - 1)]

  return (
    <div style={excelWrapStyle}>
      {sheets.length > 1 && (
        <div style={excelTabsStyle}>
          {sheets.map((item, index) => (
            <button
              key={item.name}
              type="button"
              onClick={() => setActive(index)}
              style={{ ...excelTabStyle, ...(index === active ? excelTabActiveStyle : null) }}
            >
              {item.name}
            </button>
          ))}
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto', background: '#fff' }}>
        <table style={excelTableStyle}>
          <tbody>
            {sheet.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} style={excelCellStyle}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {sheet.truncated && (
          <div style={{ padding: 8, color: '#666', fontSize: 12 }}>仅显示前 {EXCEL_MAX_ROWS} 行</div>
        )}
      </div>
    </div>
  )
}

function Loading({ label }: { label: string }): React.JSX.Element {
  return (
    <div style={loadingStyle}>
      <P.StateDot size={28} />
      <div style={{ fontSize: 12, color: 'var(--wx-label-tertiary)' }}>{label}</div>
    </div>
  )
}

function Failed({ error }: { error: string }): React.JSX.Element {
  return (
    <div style={loadingStyle}>
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--wx-label-primary)' }}>解析失败</div>
      <div style={{ fontSize: 12, color: 'var(--wx-label-tertiary)' }}>{error}</div>
    </div>
  )
}

const loadingStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  height: '100%',
  padding: 24,
  textAlign: 'center',
}

const officeHostStyle: React.CSSProperties = {
  position: 'relative',
  flex: 1,
  minHeight: 0,
  overflow: 'hidden',
  background: 'var(--wx-bg-layer-1)',
  color: 'var(--wx-label-primary)',
}

const officeOverlayStyle: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: 'var(--wx-bg-layer-1)',
}

const excelWrapStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: 'flex',
  flexDirection: 'column',
}

const excelTabsStyle: React.CSSProperties = {
  flex: 'none',
  display: 'flex',
  gap: 2,
  padding: '6px 8px 0',
  overflowX: 'auto',
  background: 'var(--wx-bg-layer-1)',
}

const excelTabStyle: React.CSSProperties = {
  padding: '4px 10px',
  borderRadius: 6,
  border: '1px solid var(--wx-border-l1)',
  background: 'var(--wx-bg-layer-1)',
  color: 'var(--wx-label-secondary)',
  font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  cursor: 'default',
}

const excelTabActiveStyle: React.CSSProperties = {
  background: 'var(--wx-bg-layer-3)',
  color: 'var(--wx-label-primary)',
}

const excelTableStyle: React.CSSProperties = {
  borderCollapse: 'collapse',
  font: '12px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  color: '#222',
}

const excelCellStyle: React.CSSProperties = {
  border: '1px solid #e1e5ee',
  padding: '3px 8px',
  whiteSpace: 'pre-wrap',
  minWidth: 40,
}
