/**
 * 补丁解析与应用（P2-1 / P2-2）。
 *
 * 支持两种输入：
 *   1. Codex 风格补丁文本（`*** Begin Patch` … `*** End Patch`）；
 *   2. 结构化 `edits` 数组（模型更容易生成，也更容易校验）。
 *
 * 两种输入都归一成 `FileOp[]`，然后**原子地**落盘：
 *   - 先算出每个文件的 before / after；
 *   - 全部写入同目录的临时文件；
 *   - 逐个 rename 到目标；
 *   - 任一步失败则用备份回滚，保证工作区不变。
 *
 * 为什么不用 `fs.writeFileSync` 逐个写：中途失败会留下「改了一半」的
 * 工作区，模型下一次编辑会基于错误的前提继续。
 */
import fs from 'node:fs'
import path from 'node:path'

export interface FileOp {
  path: string
  /** 完整覆盖（Add File / 结构化 content）。 */
  content?: string
  /** 追加到文件末尾。 */
  append?: string
  /** 精确替换（Update File 的单个 hunk）。 */
  oldString?: string
  newString?: string
  replaceAll?: boolean
  /** 删除文件。 */
  delete?: boolean
}

export interface ParsedPatch {
  ops: FileOp[]
  /** 解析过程中跳过的行（诊断用）。 */
  warnings: string[]
}

const BEGIN = /^\*\*\* Begin Patch\s*$/
const END = /^\*\*\* End Patch\s*$/
const UPDATE = /^\*\*\* Update File:\s*(.+?)\s*$/
const ADD = /^\*\*\* Add File:\s*(.+?)\s*$/
const DELETE = /^\*\*\* Delete File:\s*(.+?)\s*$/
const HUNK = /^@@.*$/

/**
 * 解析 Codex 风格补丁。
 *
 * 格式：
 *   *** Begin Patch
 *   *** Update File: src/a.ts
 *   @@
 *    context
 *   -old
 *   +new
 *   *** Add File: src/b.ts
 *   +内容
 *   *** Delete File: src/c.ts
 *   *** End Patch
 */
export function parsePatch(text: string): ParsedPatch {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const ops: FileOp[] = []
  const warnings: string[] = []
  let index = 0
  // 容忍没有 Begin/End 包裹的裸补丁。
  if (BEGIN.test(lines[0] ?? '')) index = 1
  let current: { kind: 'update' | 'add' | 'delete'; path: string; hunk: string[] } | undefined

  const flush = (): void => {
    if (current === undefined) return
    if (current.kind === 'delete') {
      ops.push({ path: current.path, delete: true })
    } else if (current.kind === 'add') {
      const content = current.hunk
        .filter((line) => line.startsWith('+'))
        .map((line) => line.slice(1))
        .join('\n')
      ops.push({ path: current.path, content: content.length === 0 ? '' : `${content}\n` })
    } else {
      // Update：把 hunk 切成若干「上下文 + 增删」块，每块一个 op。
      const blocks: string[][] = []
      let block: string[] = []
      for (const line of current.hunk) {
        if (HUNK.test(line)) {
          if (block.length > 0) blocks.push(block)
          block = []
          continue
        }
        block.push(line)
      }
      if (block.length > 0) blocks.push(block)
      if (blocks.length === 0) {
        warnings.push(`${current.path}: 没有 @@ 块，跳过`)
      }
      for (const lines of blocks) {
        const oldLines: string[] = []
        const newLines: string[] = []
        for (const line of lines) {
          if (line.startsWith('+')) newLines.push(line.slice(1))
          else if (line.startsWith('-')) oldLines.push(line.slice(1))
          else if (line.startsWith(' ')) {
            oldLines.push(line.slice(1))
            newLines.push(line.slice(1))
          } else if (line.length === 0) {
            // 空行按上下文处理（补丁里常见的尾空行）。
            oldLines.push('')
            newLines.push('')
          } else {
            warnings.push(`${current.path}: 无法识别的行 ${JSON.stringify(line)}，已忽略`)
          }
        }
        if (oldLines.length === 0 && newLines.length === 0) continue
        ops.push({
          path: current.path,
          oldString: oldLines.join('\n'),
          newString: newLines.join('\n'),
        })
      }
    }
    current = undefined
  }

  for (; index < lines.length; index += 1) {
    const line = lines[index] as string
    if (END.test(line)) break
    const update = UPDATE.exec(line)
    if (update !== null) {
      flush()
      current = { kind: 'update', path: update[1] as string, hunk: [] }
      continue
    }
    const add = ADD.exec(line)
    if (add !== null) {
      flush()
      current = { kind: 'add', path: add[1] as string, hunk: [] }
      continue
    }
    const del = DELETE.exec(line)
    if (del !== null) {
      flush()
      current = { kind: 'delete', path: del[1] as string, hunk: [] }
      continue
    }
    if (current !== undefined) current.hunk.push(line)
  }
  flush()
  return { ops, warnings }
}

/** 把结构化 `edits` 归一成 FileOp[]。 */
export function opsFromEdits(edits: unknown): FileOp[] {
  if (!Array.isArray(edits)) return []
  const ops: FileOp[] = []
  for (const entry of edits) {
    if (entry === null || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const target = typeof record.path === 'string' ? record.path.trim() : ''
    if (target.length === 0) continue
    if (record.delete === true) {
      ops.push({ path: target, delete: true })
      continue
    }
    if (typeof record.content === 'string') {
      ops.push({ path: target, content: record.content })
      continue
    }
    const oldString = typeof record.old_string === 'string' ? record.old_string : undefined
    const newString = typeof record.new_string === 'string' ? record.new_string : undefined
    if (oldString === undefined || newString === undefined) continue
    ops.push({
      path: target,
      oldString,
      newString,
      ...(record.replace_all === true ? { replaceAll: true } : {}),
    })
  }
  return ops
}

export interface PreparedChange {
  op: FileOp
  target: string
  before: string
  after: string
  existed: boolean
}

/** 把 op 应用到 before 文本上；返回 after。 */
export function applyOpToText(op: FileOp, before: string): string {
  if (op.delete === true) return ''
  if (op.content !== undefined) return op.content
  if (op.append !== undefined) return `${before}${op.append}`
  const oldString = op.oldString ?? ''
  const newString = op.newString ?? ''
  if (oldString.length === 0) throw new Error('old_string 不能为空')
  const count = before.split(oldString).length - 1
  if (count === 0) throw new Error('old_string 未命中')
  if (count > 1 && op.replaceAll !== true) {
    throw new Error(`old_string 出现 ${count} 次，需要 replace_all=true 或更长的上下文`)
  }
  return op.replaceAll === true ? before.split(oldString).join(newString) : before.replace(oldString, newString)
}

/**
 * 原子落盘一组变更。
 *
 * 流程：算 after → 写临时文件 → rename → 失败回滚。
 * 返回每个文件的 before / after，供调用方生成 diff。
 */
export function applyChangesAtomically(
  root: string,
  ops: readonly FileOp[],
  resolve: (input: string) => string,
): { changes: PreparedChange[]; rolledBack: boolean } {
  const prepared: PreparedChange[] = []
  // 同一文件的多个 op 按顺序叠加。
  const byPath = new Map<string, FileOp[]>()
  for (const op of ops) {
    const list = byPath.get(op.path) ?? []
    list.push(op)
    byPath.set(op.path, list)
  }
  for (const [relative, list] of byPath) {
    const target = resolve(relative)
    let existed = false
    let before = ''
    try {
      if (fs.existsSync(target)) {
        existed = true
        before = fs.readFileSync(target, 'utf8')
      }
    } catch {
      throw new Error(`无法读取文件：${target}`)
    }
    let after = before
    for (const op of list) after = applyOpToText(op, after)
    prepared.push({ op: list[list.length - 1] as FileOp, target, before, after, existed })
  }

  // 备份 → 写临时文件 → rename。
  const backups = new Map<string, string | undefined>()
  const written: string[] = []
  try {
    for (const change of prepared) {
      if (!backups.has(change.target)) {
        backups.set(change.target, change.existed ? fs.readFileSync(change.target, 'utf8') : undefined)
      }
      if (change.op.delete === true) {
        if (change.existed) fs.rmSync(change.target)
        written.push(change.target)
        continue
      }
      fs.mkdirSync(path.dirname(change.target), { recursive: true })
      const tmp = path.join(
        path.dirname(change.target),
        `.${path.basename(change.target)}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`,
      )
      fs.writeFileSync(tmp, change.after, 'utf8')
      fs.renameSync(tmp, change.target)
      written.push(change.target)
    }
  } catch (error) {
    // 回滚：恢复备份，删除新建的文件。
    for (const target of written) {
      const backup = backups.get(target)
      try {
        if (backup === undefined) {
          if (fs.existsSync(target)) fs.rmSync(target)
        } else {
          fs.writeFileSync(target, backup, 'utf8')
        }
      } catch {
        /* 回滚失败也要继续回滚其余文件 */
      }
    }
    throw new Error(`写入失败，已回滚：${error instanceof Error ? error.message : String(error)}`)
  }
  return { changes: prepared, rolledBack: false }
}