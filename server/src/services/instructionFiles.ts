/**
 * 项目指令候选链（X-7）。
 *
 * 追平 DSH `dsh-agent-instructions` 的核心契约并贴合 Wexora 的 `## guidance` 分层：
 * - 候选顺序：用户级 `~/.wexora/AGENTS.md` → 项目根到 `cwd` 的逐目录
 *   `WEXORA.md` / `AGENTS.md` / `AGENTS.local.md`；
 * - 单文件读取上限 `maxSourceBytes`（默认 256KB，超出截断读入并标 `truncated`）；
 * - 同目录内 SHA-1 内容相同的文件折叠去重；
 * - 总字节预算 `maxBytes`（默认 48KB）：最具体优先保留，先丢最宽泛文件，
 *   只剩最具体文件仍超预算时再截断最具体文件，丢弃项记入 `omitted`；
 * - 解析时识别 `## guidance` / `## hook` 槽位；其余 `##` 段（含 `## Contract` /
 *   `## Identity` 与未知标题）内容仍作为普通项目文本保留在 `guidance` 里（user 通道，
 *   不提升权限），同时把槽位名记入 `ignored` 供 `session/instructions-ignored` 事件审计。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const INSTRUCTION_CANDIDATE_NAMES = ['WEXORA.md', 'AGENTS.md', 'AGENTS.local.md'] as const
const KNOWN_SLOTS = new Set(['guidance', 'hook'])

export interface InstructionChainItem {
  path: string
  scope: string
  text: string
  truncated: boolean
  digest: string
}

export interface InstructionChainResult {
  chain: InstructionChainItem[]
  omitted: string[]
  totalBytes: number
}

export interface InstructionPromptParts {
  guidance: string
  ignored: string[]
}

export function sha1Hex(text: string): string {
  return createHash('sha1').update(text, 'utf8').digest('hex')
}

/** 按字节上限截断字符串（不切坏 UTF-8 码点）。 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  return new TextDecoder('utf-8').decode(buf.subarray(0, maxBytes)).replace(/\uFFFD+$/, '')
}

/** 按估算 token 上限截断字符串（从尾部保留，最具体的说明通常在末尾）。 */
export function truncateByEstimateTokens(text: string, maxTokens: number, estimate: (t: string) => number): string {
  if (estimate(text) <= maxTokens) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimate(text.slice(text.length - mid)) <= maxTokens) lo = mid
    else hi = mid - 1
  }
  if (lo <= 0) return ''
  return `…（指令过长已按 token 预算截断）\n${text.slice(text.length - lo)}`
}

/** 用户级指令文件路径（测试可用 WEXORA_INSTRUCTION_USER_FILE 重定向，避免碰真家目录）。 */
export function userInstructionFile(): string {
  const override = process.env.WEXORA_INSTRUCTION_USER_FILE
  if (override !== undefined && override.trim().length > 0) return path.resolve(override.trim())
  return path.join(os.homedir(), '.wexora', 'AGENTS.md')
}

/** 从 cwd 向上找项目根（含 `.git` 的最近祖先目录），找不到返回 cwd。 */
export function findInstructionRoot(cwd: string): string {
  let dir = path.resolve(cwd)
  while (true) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return dir
    } catch {
      /* ignore */
    }
    const parent = path.dirname(dir)
    if (parent === dir) return path.resolve(cwd)
    dir = parent
  }
}

/** 从 targetDir 到 rootDir（含两端）按从浅到深的顺序列出祖先链。 */
export function directoriesBetween(rootDir: string, targetDir: string): string[] {
  const root = path.resolve(rootDir)
  const target = path.resolve(targetDir)
  const chain: string[] = []
  let cur = target
  const rootLower = process.platform === 'win32' ? root.toLowerCase() : root
  while (true) {
    const curKey = process.platform === 'win32' ? cur.toLowerCase() : cur
    if (curKey === rootLower) {
      chain.push(cur)
      break
    }
    if (!curKey.startsWith(rootLower.endsWith(path.sep) ? rootLower : rootLower + path.sep)) {
      // targetDir 不在 rootDir 内：只返回 targetDir 自身一层。
      return [target]
    }
    chain.push(cur)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return chain.reverse()
}

function readCandidate(file: string, maxSourceBytes: number): { text: string; truncated: boolean } | undefined {
  try {
    if (!fs.existsSync(file)) return undefined
    const stat = fs.statSync(file)
    if (!stat.isFile()) return undefined
    const raw = fs.readFileSync(file, 'utf8')
    const text = raw.length > maxSourceBytes ? truncateUtf8(raw, maxSourceBytes) : raw
    if (text.trim().length === 0) return undefined
    return { text, truncated: raw.length > maxSourceBytes }
  } catch {
    return undefined
  }
}

/** 解析一个候选文件文本 → 合并 guidance + 被忽略的特权槽位名列表。 */
export function parseInstructionText(text: string): InstructionPromptParts {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let currentHeading: string | undefined
  let buffer: string[] = []
  const preamble: string[] = []
  const guidanceParts: string[] = []
  const ignored: string[] = []
  const flush = (): void => {
    const body = buffer.join('\n').trim()
    buffer = []
    if (currentHeading === undefined) {
      if (body.length > 0) preamble.push(body)
      return
    }
    if (KNOWN_SLOTS.has(currentHeading)) {
      if (body.length > 0) guidanceParts.push(body)
    } else {
      // contract / identity / 未知段：不当作特权槽位合并，作为普通项目内容保留，并记 ignored 供审计。
      if (body.length > 0) guidanceParts.push(`## ${currentHeading}\n${body}`)
      ignored.push(currentHeading)
    }
  }
  for (const line of lines) {
    const match = line.match(/^##\s+(.+?)\s*$/)
    if (match !== null) {
      flush()
      currentHeading = match[1]!.trim()
      continue
    }
    buffer.push(line)
  }
  flush()
  const all = [...preamble, ...guidanceParts].filter((part) => part.length > 0)
  return { guidance: all.join('\n\n'), ignored: [...new Set(ignored)] }
}

/**
 * 加载项目指令链。
 * `rootDir` 显式传入时只扫描 rootDir → cwd 的目录；未传时自动探测 `.git` 根。
 */
export function loadInstructionChain(options: {
  cwd: string
  rootDir?: string
  maxBytes?: number
  maxSourceBytes?: number
  includeUserLevel?: boolean
}): InstructionChainResult {
  const cwd = path.resolve(options.cwd)
  const rootDir = path.resolve(options.rootDir ?? findInstructionRoot(cwd))
  const maxBytes = options.maxBytes ?? 48_000
  const maxSourceBytes = options.maxSourceBytes ?? 256_000

  const candidates: Array<{ file: string; scope: string }> = []
  if (options.includeUserLevel !== false) {
    candidates.push({ file: userInstructionFile(), scope: 'user' })
  }
  for (const dir of directoriesBetween(rootDir, cwd)) {
    for (const name of INSTRUCTION_CANDIDATE_NAMES) {
      candidates.push({ file: path.join(dir, name), scope: dir })
    }
  }

  const perScopeDigests = new Map<string, Set<string>>()
  const broadToSpecific: InstructionChainItem[] = []
  for (const { file, scope } of candidates) {
    const loaded = readCandidate(file, maxSourceBytes)
    if (loaded === undefined) continue
    const digest = sha1Hex(loaded.text)
    const seen = perScopeDigests.get(scope) ?? new Set<string>()
    if (seen.has(digest)) continue
    seen.add(digest)
    perScopeDigests.set(scope, seen)
    broadToSpecific.push({
      path: file,
      scope,
      text: loaded.text,
      truncated: loaded.truncated,
      digest,
    })
  }

  // 最具体优先保留：从 cwd（最具体）往项目根 / 用户级（最宽泛）贪心装入预算。
  const keptReversed: InstructionChainItem[] = []
  const omitted: string[] = []
  let usedBytes = 0
  for (let i = broadToSpecific.length - 1; i >= 0; i -= 1) {
    const item = broadToSpecific[i]!
    const bytes = Buffer.byteLength(item.text, 'utf8')
    if (usedBytes + bytes <= maxBytes) {
      keptReversed.push(item)
      usedBytes += bytes
      continue
    }
    if (keptReversed.length === 0 && maxBytes > 0) {
      // 只剩最具体文件仍超预算：截断最具体文件本身。
      const text = truncateUtf8(item.text, maxBytes)
      keptReversed.push({ ...item, text, truncated: true })
      usedBytes = Buffer.byteLength(text, 'utf8')
    } else {
      omitted.push(item.path)
    }
  }
  const totalBytes = usedBytes
  const chain = keptReversed.reverse()
  return { chain, omitted, totalBytes }
}
