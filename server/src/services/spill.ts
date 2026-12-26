/**
 * G-2：工具结果 spill（落盘 + head/tail 预览 + 取回指引）。
 *
 * 旧行为：`run_command` 等工具输出超限后**直接丢弃**，只追加一行「请调大
 * max_output_bytes 或改用 background 任务」——把成本转嫁给模型（重跑一次命令），
 * 数据永久丢失。内核（`dsh-spill-policy` + `dsh-spill-local`）的做法是：全文
 * 落盘，模型侧只看到有界预览 + 路径 + 取回指引。
 *
 * 落盘布局（对齐 `dsh-spill-local`）：
 *   `<dataDir>/spill/session-<sha256(sessionId) 前 16 位>/<random>-<safeName>.<ext>`
 *
 * 相对内核的超出（文档 §12 G-2 的「可超越点」）：
 *   - `pruneSpill()` 按保留期 GC（内核明确说 spill 文件「会持续存在，直到外部
 *     清理为止」，这是它的未实现项）；
 *   - 按会话聚合目录，`dropSpill(sessionId)` 可在会话删除时整目录清掉。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dataDir } from '../store/paths.js'

/** 模型侧内联上限（字节）。与内核 `spill-policy.maxInlineBytes: 50000` 一致。 */
export const DEFAULT_MAX_INLINE_BYTES = 50_000
/** spill 文件的默认保留期：7 天。 */
export const DEFAULT_SPILL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
/** 预览保留的 head / tail 字节数。 */
const PREVIEW_HEAD_BYTES = 4_000
const PREVIEW_TAIL_BYTES = 2_000
/** 目录名里的会话哈希长度。 */
const SESSION_HASH_LEN = 16

/** 不参与 spill 的工具：`read_file` 会形成 `read → spill → read again` 循环，
 * `write_file` / `edit_file` / `apply_patch` 的正文不是「输出」。 */
const SPILL_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'apply_patch',
  'view_image',
])

export function shouldSpillTool(name: string): boolean {
  return !SPILL_EXEMPT_TOOLS.has(name)
}

/** spill 根目录（`WEXORA_SPILL_ROOT` 可覆盖，验证脚本用）。 */
export function spillRoot(): string {
  const override = process.env.WEXORA_SPILL_ROOT
  if (override !== undefined && override.trim().length > 0) return path.resolve(override.trim())
  return path.join(dataDir(), 'spill')
}

/** 某个会话的 spill 目录（不存在时创建）。 */
export function spillSessionDir(sessionId: string | undefined): string {
  const hash = crypto.createHash('sha256').update(sessionId ?? 'global').digest('hex').slice(0, SESSION_HASH_LEN)
  const dir = path.join(spillRoot(), `session-${hash}`)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // 已存在的目录也补一次权限（0700 等价），避免旧版本创建的 0755 目录留着。
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    /* Windows 上 chmod 语义有限，忽略 */
  }
  return dir
}

/** 目标路径是否落在 spill 根内（`read_file` 据此放行）。 */
export function isSpillPath(target: string): boolean {
  const resolved = path.resolve(target)
  const root = path.resolve(spillRoot())
  return resolved === root || resolved.startsWith(`${root}${path.sep}`)
}

/** 把文件名洗成安全的短名（只留字母数字与 `-_`）。 */
function safeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'output'
}

/** 从内容推测扩展名，方便模型用 grep / read 时识别格式。 */
function extensionOf(text: string): string {
  const trimmed = text.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(text)
      return 'json'
    } catch {
      /* 不是合法 JSON */
    }
  }
  if (trimmed.startsWith('<?xml') || trimmed.startsWith('<')) return 'txt'
  return 'txt'
}

export interface SpillResult {
  /** 落盘的完整路径（模型可直接 `read_file` 它）。 */
  path: string
  /** 全文写入的字节数。 */
  bytes: number
}

/**
 * 把全文写进 spill 目录。
 *
 * 返回路径而不是把内容留在内存里——调用方拿到后替换模型侧结果。
 */
export function spillText(sessionId: string | undefined, toolName: string, text: string): SpillResult {
  const dir = spillSessionDir(sessionId)
  const suffix = extensionOf(text)
  const file = path.join(dir, `${crypto.randomBytes(6).toString('hex')}-${safeName(toolName)}.${suffix}`)
  fs.writeFileSync(file, text, 'utf8')
  return { path: file, bytes: Buffer.byteLength(text, 'utf8') }
}

/** 按字节切分（不切断多字节字符：切完再修掉尾部半截 UTF-8）。 */
function sliceBytes(text: string, from: number, to: number): string {
  const buffer = Buffer.from(text, 'utf8')
  const slice = buffer.subarray(from, Math.min(to, buffer.length))
  return slice.toString('utf8')
}

/**
 * 生成模型侧的有界预览：head + 省略标记 + tail。
 *
 * 保留 tail 很重要：构建日志 / 测试输出的**结论**几乎总在最后几行，只留 head
 * 会让模型看不到失败原因。
 */
export function spillPreview(text: string, totalBytes: number): string {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= PREVIEW_HEAD_BYTES + PREVIEW_TAIL_BYTES) {
    return `${sliceBytes(text, 0, buffer.length)}\n\n[spill] 全文 ${totalBytes} 字节已落盘，未截断。`
  }
  const head = sliceBytes(text, 0, PREVIEW_HEAD_BYTES)
  const tail = sliceBytes(text, buffer.length - PREVIEW_TAIL_BYTES, buffer.length)
  return `${head}\n\n… [spill] 中间省略 ${totalBytes - PREVIEW_HEAD_BYTES - PREVIEW_TAIL_BYTES} 字节 …\n\n${tail}`
}

/** 组装替换后的模型侧文本（预览 + 取回指引）。 */
export function spilledContent(
  text: string,
  totalBytes: number,
  spill: SpillResult,
  toolName: string,
): string {
  return [
    spillPreview(text, totalBytes),
    '',
    `—— 完整输出（${spill.bytes} 字节）已落盘：${spill.path}`,
    '取回方式：`read_file({ path: "<上面的路径>" })` 分页读，或 `grep` 该路径。',
    `这是 ${toolName} 的完整结果，不是截断；重跑命令会得到不同的输出。`,
  ].join('\n')
}

export interface PruneResult {
  removedFiles: number
  removedBytes: number
  removedDirs: number
}

/**
 * 按保留期清理 spill 文件（G-2 的超越点：内核没有 GC）。
 *
 * `olderThanMs` 为 0 时只删空目录。返回删除统计，便于审计。
 */
export function pruneSpill(olderThanMs: number = DEFAULT_SPILL_RETENTION_MS, now: number = Date.now()): PruneResult {
  const root = spillRoot()
  const result: PruneResult = { removedFiles: 0, removedBytes: 0, removedDirs: 0 }
  if (!fs.existsSync(root)) return result
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(root, entry.name)
    let files: fs.Dirent[]
    try {
      files = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.isFile()) continue
      const target = path.join(dir, file.name)
      let stat: fs.Stats
      try {
        stat = fs.statSync(target)
      } catch {
        continue
      }
      if (olderThanMs > 0 && now - stat.mtimeMs < olderThanMs) continue
      try {
        fs.unlinkSync(target)
        result.removedFiles += 1
        result.removedBytes += stat.size
      } catch {
        /* 正在被读 / 权限不足：跳过 */
      }
    }
    try {
      if (fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir)
        result.removedDirs += 1
      }
    } catch {
      /* 目录非空 / 竞争 */
    }
  }
  return result
}

/** 会话结束 / 删除时清掉它的 spill 目录。 */
export function dropSpill(sessionId: string | undefined): number {
  const dir = spillSessionDir(sessionId)
  let removed = 0
  try {
    const files = fs.readdirSync(dir, { withFileTypes: true })
    for (const file of files) {
      if (file.isFile()) {
        try {
          fs.unlinkSync(path.join(dir, file.name))
          removed += 1
        } catch {
          /* 忽略 */
        }
      }
    }
    fs.rmdirSync(dir)
  } catch {
    /* 目录不存在 */
  }
  return removed
}

/** 当前 spill 占用（字节）。用于监控磁盘增长。 */
export function spillUsage(): { files: number; bytes: number } {
  const root = spillRoot()
  let files = 0
  let bytes = 0
  const walk = (dir: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(target)
      } else if (entry.isFile()) {
        try {
          bytes += fs.statSync(target).size
          files += 1
        } catch {
          /* 忽略 */
        }
      }
    }
  }
  walk(root)
  return { files, bytes }
}

/** 给验证脚本用：临时把 spill 根指到别处。 */
export function __spillRootOverride(dir: string | undefined): void {
  if (dir === undefined) {
    delete process.env.WEXORA_SPILL_ROOT
  } else {
    process.env.WEXORA_SPILL_ROOT = dir
  }
}

/** 平台相关的临时目录（供 `read_file` 白名单之外的调用方参考）。 */
export function spillTempHint(): string {
  return os.tmpdir()
}