/**
 * Diff 单段（hunk）撤销的纯函数实现（A2）。
 *
 * 设计原则：**宁可报冲突也绝不盲目覆盖**。
 * 工具落盘后文件可能又被后续编辑改过，所以只有在当前文件里能唯一、精确匹配到
 * 该段产出的 `newText` 时，才把它替换回 `oldText`；否则返回结构化冲突原因。
 * 全程按 `\n` 归一比较，写回时恢复原文件的 CRLF / LF 行尾风格。
 */

export type ReverseEditFailureCode = 'EMPTY' | 'NOT_FOUND' | 'AMBIGUOUS' | 'ALREADY_REVERTED'

export type ReverseEditResult =
  | { ok: true; nextContent: string }
  | { ok: false; code: ReverseEditFailureCode; message: string }

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx < 0) return count
    count += 1
    pos = idx + needle.length
  }
}

/** 计算在文件中唯一匹配的位置（优先精确匹配；忽略首尾空白后唯一再兜底一次）。 */
export function reverseEditContent(currentContent: string, oldText: string | null | undefined, newText: string): ReverseEditResult {
  const beforeRaw = oldText ?? ''
  if (beforeRaw === newText) {
    return { ok: false, code: 'EMPTY', message: '这段内容没有实际差异，无需撤销。' }
  }

  const crlf = currentContent.includes('\r\n')
  const normalize = (s: string): string => s.replace(/\r\n/g, '\n')
  const current = normalize(currentContent)
  // 保留尾部换行参与匹配，避免把整行替换退化成半行拼接。
  const needle = normalize(newText)
  const replacement = normalize(beforeRaw)

  if (needle.length === 0) {
    return { ok: false, code: 'EMPTY', message: '这段改动产出为空，无法自动撤销。' }
  }

  const firstIdx = current.indexOf(needle)
  if (firstIdx < 0) {
    // 看看是不是已经撤销过了（oldText 已存在而 newText 已不在）。
    if (replacement.trim().length > 0 && current.includes(replacement)) {
      return { ok: false, code: 'ALREADY_REVERTED', message: '文件当前已是撤销后的内容，这段改动可能已被回退过。' }
    }
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: '文件在这段修改之后又有新变化，已找不到当时写入的原文，为安全起见未做覆盖。',
    }
  }
  if (countOccurrences(current, needle) > 1) {
    return {
      ok: false,
      code: 'AMBIGUOUS',
      message: '这段内容在文件中出现了多次，无法确定要撤销哪一处，请手动定位处理。',
    }
  }

  const next = current.slice(0, firstIdx) + replacement + current.slice(firstIdx + needle.length)
  return {
    ok: true,
    nextContent: crlf ? next.replace(/\n/g, '\r\n') : next,
  }
}

/** 撤销「新建文件」时校验当前文件是否仍是当时写入的原样（防止误删用户后续编辑成果）。 */
export function canDeleteCreatedFile(currentContent: string, expectedNewText: string): boolean {
  return currentContent.replace(/\r\n/g, '\n') === expectedNewText.replace(/\r\n/g, '\n')
}
