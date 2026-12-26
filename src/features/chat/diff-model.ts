/**
 * 真 Diff 行模型（P2-3）：基于 jsdiff 计算交错的行级 before/after，
 * 提供行号、未变更段折叠与并排（split）对齐行。
 */
import { diffLines } from 'diff'

export interface DiffRow {
  key: string
  kind: 'context' | 'add' | 'del'
  text: string
  oldNo: number | null
  newNo: number | null
}

export type FoldedItem =
  | { type: 'line'; row: DiffRow }
  | { type: 'fold'; key: string; hidden: DiffRow[] }

export function buildDiffRows(oldText: string | null, newText: string): DiffRow[] {
  const parts = diffLines(oldText ?? '', newText, { stripTrailingCr: true } as Parameters<typeof diffLines>[2])
  const rows: DiffRow[] = []
  let oldNo = 1
  let newNo = 1

  const pushLines = (value: string, kind: 'context' | 'add' | 'del'): void => {
    // diffLines 每段 value 末尾带 \n（最后一段除外），split 后去掉末尾空串避免假空行。
    const lines = value.split('\n')
    if (lines.length > 0 && lines.at(-1) === '') lines.pop()
    for (const line of lines) {
      if (kind === 'context') {
        rows.push({ key: `r${rows.length}`, kind, text: line, oldNo: oldNo++, newNo: newNo++ })
      } else if (kind === 'del') {
        rows.push({ key: `r${rows.length}`, kind, text: line, oldNo: oldNo++, newNo: null })
      } else {
        rows.push({ key: `r${rows.length}`, kind, text: line, oldNo: null, newNo: newNo++ })
      }
    }
  }

  let index = 0
  while (index < parts.length) {
    const part = parts[index]!
    if (part.added) {
      // 收集连续 add 段，与前一个 removed 段按块交错排列（官方是先把所有 - 画完再画所有 +）。
      let addBuf = ''
      while (index < parts.length && parts[index]!.added) {
        addBuf += parts[index]!.value
        index += 1
      }
      pushLines(addBuf, 'add')
      continue
    }
    if (part.removed) {
      const curRemoved = part.value
      index += 1
      if (index < parts.length && parts[index]!.added) {
        // 相邻 -/+ 配对：一行一交错（先一行 del 再对应一行 add），更接近 GitHub 阅读体验。
        const addText = parts[index]!.value
        index += 1
        const delLines = curRemoved.replace(/\n$/, '').split('\n')
        const addLines = addText.replace(/\n$/, '').split('\n')
        const maxLen = Math.max(delLines.length, addLines.length)
        for (let k = 0; k < maxLen; k += 1) {
          if (k < delLines.length) {
            rows.push({ key: `r${rows.length}`, kind: 'del', text: delLines[k]!, oldNo: oldNo++, newNo: null })
          }
          if (k < addLines.length) {
            rows.push({ key: `r${rows.length}`, kind: 'add', text: addLines[k]!, oldNo: null, newNo: newNo++ })
          }
        }
        continue
      }
      pushLines(curRemoved, 'del')
      continue
    }
    pushLines(part.value, 'context')
    index += 1
  }
  return rows
}

export function diffStats(rows: readonly DiffRow[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.kind === 'add') added += 1
    else if (row.kind === 'del') removed += 1
  }
  return { added, removed }
}

/** 折叠长 context 段中间部分（首尾各保留 `edge` 行），点击展开时传入 `expanded=true` 返回全部。 */
export function foldContextRows(rows: readonly DiffRow[], edge = 3, expanded = false): FoldedItem[] {
  if (expanded) return rows.map((row) => ({ type: 'line', row }))
  const out: FoldedItem[] = []
  let cursor = 0
  while (cursor < rows.length) {
    if (rows[cursor]!.kind !== 'context') {
      out.push({ type: 'line', row: rows[cursor]! })
      cursor += 1
      continue
    }
    let end = cursor
    while (end < rows.length && rows[end]!.kind === 'context') end += 1
    const block = rows.slice(cursor, end)
    if (block.length <= edge * 2 + 2) {
      for (const row of block) out.push({ type: 'line', row })
    } else {
      for (const row of block.slice(0, edge)) out.push({ type: 'line', row })
      out.push({ type: 'fold', key: `fold-${cursor}`, hidden: block.slice(edge, block.length - edge) })
      for (const row of block.slice(block.length - edge)) out.push({ type: 'line', row })
    }
    cursor = end
  }
  return out
}

export interface SplitRowPair {
  key: string
  left: DiffRow | null
  right: DiffRow | null
}

/** 并排视图：del 与 add 同行左右对齐，context 左右同显。 */
export function toSplitPairs(rows: readonly DiffRow[]): SplitRowPair[] {
  const out: SplitRowPair[] = []
  let i = 0
  while (i < rows.length) {
    const row = rows[i]!
    if (row.kind === 'context') {
      out.push({ key: `s-${row.key}`, left: row, right: row })
      i += 1
      continue
    }
    const dels: DiffRow[] = []
    const adds: DiffRow[] = []
    while (i < rows.length && rows[i]!.kind !== 'context') {
      if (rows[i]!.kind === 'del') dels.push(rows[i]!)
      else adds.push(rows[i]!)
      i += 1
    }
    const count = Math.max(dels.length, adds.length)
    for (let k = 0; k < count; k += 1) {
      const left = dels[k] ?? null
      const right = adds[k] ?? null
      out.push({ key: `sp-${left?.key ?? ''}-${right?.key ?? ''}`, left, right })
    }
  }
  return out
}
