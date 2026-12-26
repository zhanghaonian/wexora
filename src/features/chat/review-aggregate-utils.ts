/**
 * 回合变更审阅汇总纯逻辑（清单第 2 项）：跨文件批注提示词拼装、多轮变更净额合并、
 * 单文件与总计 +A/-D 统计。无 React / CSS / DOM 依赖，便于 node 单测。
 */

import { buildDiffRows, diffStats } from './diff-model'
import type { TurnChangeFile } from './turn-changes-card'
import type { SessionInlineComment } from './diff-comment-store'

export function fileDiffStats(file: { oldText: string | null; newText: string; truncated?: boolean }): {
  added: number
  removed: number
} {
  if (file.truncated) return { added: 0, removed: 0 }
  return diffStats(buildDiffRows(file.oldText, file.newText))
}

export function totalDiffStats(files: readonly TurnChangeFile[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const file of files) {
    const s = fileDiffStats(file)
    added += s.added
    removed += s.removed
  }
  return { added, removed }
}

/**
 * 把多轮 `session.turnChanges` 结果按文件路径合并为「全会话累计净变更」。
 *
 * - 同一文件多轮修改：保留最早轮次的 `oldText` 与最晚轮次的 `newText`；
 * - 轮内先增后删或改回原文的净零文件（added=0 且 removed=0）不列入累计审阅；
 * - `truncated` 任一子段截断则合并后标截断（不强行展示大文件 diff）。
 */
export function mergeTurnChangeFiles(turnsInChronologicalOrder: readonly (readonly TurnChangeFile[])[]): TurnChangeFile[] {
  const order: string[] = []
  const merged = new Map<string, { path: string; oldText: string | null; newText: string; truncated: boolean }>()

  for (const group of turnsInChronologicalOrder) {
    for (const file of group) {
      const key = file.path.replace(/\\/g, '/')
      const prev = merged.get(key)
      if (prev === undefined) {
        order.push(key)
        merged.set(key, {
          path: file.path,
          oldText: file.status === 'added' && (file.oldText === '' || file.oldText === null) ? null : file.oldText,
          newText: file.newText,
          truncated: file.truncated === true,
        })
      } else {
        merged.set(key, {
          path: prev.path,
          oldText: prev.oldText,
          newText: file.newText,
          truncated: prev.truncated || file.truncated === true,
        })
      }
    }
  }

  const out: TurnChangeFile[] = []
  for (const key of order) {
    const item = merged.get(key)!
    const stats = fileDiffStats({ oldText: item.oldText, newText: item.newText, truncated: item.truncated })
    if (!item.truncated && stats.added === 0 && stats.removed === 0) continue
    const status: TurnChangeFile['status'] =
      (item.oldText === null || item.oldText === '') && item.newText !== ''
        ? 'added'
        : item.newText === '' && item.oldText !== null && item.oldText !== ''
          ? 'deleted'
          : 'modified'
    out.push({
      path: item.path,
      oldText: item.oldText,
      newText: item.newText,
      status,
      ...(item.truncated ? { truncated: true } : {}),
    })
  }
  return out
}

/** 把跨文件行级批注按文件分组拼成发给模型的提示词。 */
export function buildAggregatedCommentsPrompt(
  comments: ReadonlyArray<Pick<SessionInlineComment, 'path' | 'label' | 'text'>>,
  extraNote?: string,
): string {
  const byPath = new Map<string, Array<{ label: string; text: string }>>()
  for (const c of comments) {
    const list = byPath.get(c.path) ?? []
    list.push({ label: c.label, text: c.text })
    byPath.set(c.path, list)
  }
  const lines = ['请根据以下代码行级批注修改文件（Address inline comments）：']
  for (const [path, list] of byPath.entries()) {
    lines.push(`文件 \`${path}\`：`)
    for (const item of list) {
      lines.push(`- ${item.label}：${item.text}`)
    }
  }
  const note = extraNote?.trim()
  if (note) lines.push(`补充说明：${note}`)
  return lines.join('\n')
}
