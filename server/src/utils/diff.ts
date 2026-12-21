/**
 * 行级 unified diff（P3-06）。
 *
 * 用于工具调用预检 / 审批展示：不写文件，只返回 before/after 差异。
 * 大文件退化为「前后摘要」，避免 O(n*m) LCS 爆内存。
 */

export interface DiffResult {
  before: string
  after: string
  diff: string
  changed: boolean
  truncated: boolean
}

const MAX_LINES = 2_000

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.replace(/\r\n/g, '\n').split('\n')
}

/** 最长公共子序列（行级）；超过 MAX_LINES 返回 null。 */
function lcs(a: string[], b: string[]): number[][] | null {
  if (a.length > MAX_LINES || b.length > MAX_LINES) return null
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        a[i] === b[j]
          ? (table[i + 1]![j + 1] as number) + 1
          : Math.max(table[i + 1]![j] as number, table[i]![j + 1] as number)
    }
  }
  return table
}

export function unifiedDiff(before: string, after: string, context = 3): DiffResult {
  const a = splitLines(before)
  const b = splitLines(after)
  const changed = before !== after
  if (!changed) {
    return { before, after, diff: '', changed: false, truncated: false }
  }
  const table = lcs(a, b)
  if (table === null) {
    return {
      before,
      after,
      diff: `--- before\n+++ after\n@@ 文件过大，仅显示前后摘要 @@\n-${a.length} 行\n+${b.length} 行`,
      changed: true,
      truncated: true,
    }
  }

  type Op = { type: ' ' | '-' | '+'; line: string }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i] as string })
      i += 1
      j += 1
    } else if ((table[i + 1]![j] as number) >= (table[i]![j + 1] as number)) {
      ops.push({ type: '-', line: a[i] as string })
      i += 1
    } else {
      ops.push({ type: '+', line: b[j] as string })
      j += 1
    }
  }
  while (i < a.length) {
    ops.push({ type: '-', line: a[i] as string })
    i += 1
  }
  while (j < b.length) {
    ops.push({ type: '+', line: b[j] as string })
    j += 1
  }

  // 只输出有变化的 hunk，前后保留 context 行。
  const lines: string[] = ['--- before', '+++ after']
  let index = 0
  while (index < ops.length) {
    const nextChange = ops.findIndex((op, cursor) => cursor >= index && op.type !== ' ')
    if (nextChange < 0) break
    const start = Math.max(index, nextChange - context)
    let end = nextChange
    let lastChange = nextChange
    for (let cursor = nextChange; cursor < ops.length; cursor += 1) {
      if (ops[cursor]!.type !== ' ') lastChange = cursor
      if (cursor - lastChange > context * 2) break
      end = cursor
    }
    end = Math.min(ops.length - 1, lastChange + context)
    lines.push(`@@ -${start + 1},${end - start + 1} +${start + 1},${end - start + 1} @@`)
    for (let cursor = start; cursor <= end; cursor += 1) {
      const op = ops[cursor] as Op
      lines.push(`${op.type}${op.line}`)
    }
    index = end + 1
  }
  return { before, after, diff: lines.join('\n'), changed: true, truncated: false }
}
