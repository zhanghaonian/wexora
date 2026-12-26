/**
 * 表格公式求值（P7-06）。
 *
 * 支持：单元格引用（A1 / $B$2）、四则运算、比较、SUM/AVG/MIN/MAX/COUNT/COUNTA、
 * IF、ROUND、ABS。公式以 `=` 开头；不支持跨表 / 数组公式。
 */

export type SheetCell = string | number

export interface SheetResult {
  grid: SheetCell[][]
  formulas: number
  errors: Array<{ cell: string; error: string }>
}

function columnName(index: number): string {
  let value = index
  let name = ''
  do {
    name = String.fromCharCode(65 + (value % 26)) + name
    value = Math.floor(value / 26) - 1
  } while (value >= 0)
  return name
}

function parseRef(ref: string): { row: number; col: number } | undefined {
  const match = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim())
  if (match === null) return undefined
  let col = 0
  for (const char of (match[1] as string).toUpperCase()) col = col * 26 + (char.charCodeAt(0) - 64)
  return { row: Number(match[2]) - 1, col: col - 1 }
}

function parseRange(range: string): { start: { row: number; col: number }; end: { row: number; col: number } } | undefined {
  const [left, right] = range.split(':')
  if (left === undefined || right === undefined) return undefined
  const start = parseRef(left)
  const end = parseRef(right)
  if (start === undefined || end === undefined) return undefined
  return { start, end }
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const source = String(text ?? '').replace(/^﻿/, '')
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 1
        } else quoted = false
      } else field += char
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (char !== '\r') {
      field += char
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

function toNumber(value: SheetCell): number {
  if (typeof value === 'number') return value
  const parsed = Number(String(value).replace(/[%,$\s]/g, ''))
  return Number.isFinite(parsed) ? parsed : 0
}

export function evaluateSheet(rows: string[][]): SheetResult {
  const grid: SheetCell[][] = rows.map((row) => row.map((cell) => cell))
  const errors: Array<{ cell: string; error: string }> = []
  let formulas = 0

  const cellValue = (row: number, col: number): SheetCell => grid[row]?.[col] ?? ''
  const resolve = (token: string): number => {
    const ref = parseRef(token)
    if (ref === undefined) return toNumber(token)
    return toNumber(cellValue(ref.row, ref.col))
  }

  const evalExpression = (expression: string): number => {
    // 先展开函数，再处理单元格引用，最后做四则运算。
    let text = expression
    // 函数：SUM/AVG/MIN/MAX/COUNT/COUNTA
    text = text.replace(/\b(SUM|AVG|MIN|MAX|COUNT|COUNTA)\s*\(([^()]*)\)/gi, (_match, fn: string, args: string) => {
      const values: number[] = []
      for (const part of args.split(',')) {
        const range = parseRange(part)
        if (range !== undefined) {
          for (let row = Math.min(range.start.row, range.end.row); row <= Math.max(range.start.row, range.end.row); row += 1) {
            for (let col = Math.min(range.start.col, range.end.col); col <= Math.max(range.start.col, range.end.col); col += 1) {
              const value = cellValue(row, col)
              if (String(value).trim().length > 0) values.push(toNumber(value))
            }
          }
        } else {
          const ref = parseRef(part)
          if (ref !== undefined) values.push(toNumber(cellValue(ref.row, ref.col)))
          else if (part.trim().length > 0) values.push(toNumber(part))
        }
      }
      const upper = fn.toUpperCase()
      if (upper === 'SUM') return String(values.reduce((sum, value) => sum + value, 0))
      if (upper === 'AVG') return String(values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length)
      if (upper === 'MIN') return String(values.length === 0 ? 0 : Math.min(...values))
      if (upper === 'MAX') return String(values.length === 0 ? 0 : Math.max(...values))
      if (upper === 'COUNT') return String(values.length)
      return String(values.length)
    })
    // IF(cond, a, b)
    text = text.replace(/IF\s*\(([^,]+),([^,]+),([^()]*)\)/gi, (_match, cond: string, left: string, right: string) => {
      const compare = /^(.+?)(>=|<=|==|!=|>|<)(.+)$/.exec(cond.trim())
      let hit = false
      if (compare !== null) {
        const leftValue = resolve((compare[1] as string).trim())
        const rightValue = resolve((compare[3] as string).trim())
        const op = compare[2]
        hit =
          op === '>=' ? leftValue >= rightValue
          : op === '<=' ? leftValue <= rightValue
          : op === '==' ? leftValue === rightValue
          : op === '!=' ? leftValue !== rightValue
          : op === '>' ? leftValue > rightValue
          : leftValue < rightValue
      }
      return hit ? left.trim() : right.trim()
    })
    // ROUND(x, n) / ABS(x)
    text = text.replace(/ROUND\s*\(([^,]+),(\d+)\)/gi, (_match, value: string, digits: string) => String(Number(resolve(value.trim()).toFixed(Number(digits)))))
    text = text.replace(/ABS\s*\(([^()]*)\)/gi, (_match, value: string) => String(Math.abs(resolve(value.trim()))))
    // 单元格引用 -> 数字
    text = text.replace(/\$?[A-Za-z]{1,3}\$?\d+/g, (token) => String(resolve(token)))
    // 只做四则运算与括号，拒绝其他标识符。
    if (/[A-Za-z_$]/.test(text)) throw new Error(`不支持的表达式：${expression}`)
    if (!/^[-+*/().\s\d]+$/.test(text)) throw new Error(`非法表达式：${expression}`)
    // 表格公式求值在严格白名单字符校验（仅数字与四则运算符）后进行，不用 eval/全局作用域；
    // no-new-func 为关闭状态，保留禁用注释供开启该规则的 IDE 参考。
    // eslint-disable-next-line no-new-func
    const value = Number(new Function(`"use strict"; return (${text})`)())
    return Number.isFinite(value) ? value : 0
  }

  for (let row = 0; row < grid.length; row += 1) {
    for (let col = 0; col < (grid[row]?.length ?? 0); col += 1) {
      const raw = grid[row]?.[col]
      if (typeof raw !== 'string' || !raw.startsWith('=')) continue
      formulas += 1
      try {
        grid[row]![col] = evalExpression(raw.slice(1))
      } catch (error) {
        const cell = `${columnName(col)}${row + 1}`
        errors.push({ cell, error: error instanceof Error ? error.message : String(error) })
        grid[row]![col] = `#ERR:${cell}`
      }
    }
  }
  return { grid, formulas, errors }
}

export function sheetToCsv(grid: SheetCell[][]): string {
  const escape = (value: SheetCell): string => {
    const text = String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return `${grid.map((row) => row.map(escape).join(',')).join('\n')}\n`
}
