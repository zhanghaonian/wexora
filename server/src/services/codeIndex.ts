/**
 * 工作区语义索引（P2-5）。
 *
 * `search_text` 是正则匹配，找「实现登录的函数」这类语义查询只能靠模型
 * 自己猜路径。这里补一个轻量索引：
 *
 *   - 按文件切块（40 行，10 行重叠）；
 *   - 每块算一个 256 维特征哈希向量（复用 memory 的做法，零依赖）；
 *   - 检索时余弦相似度排序，返回文件 / 行号 / 片段。
 *
 * 为什么不上向量数据库：本地单用户、工作区通常几万文件以内，特征哈希 +
 * 余弦足够用；引入原生依赖会拖累打包。索引按文件 mtime 增量更新。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

const EMBEDDING_DIM = 256
const CHUNK_LINES = 40
const CHUNK_OVERLAP = 10
const MAX_FILE_BYTES = 512_000
const MAX_CHUNKS = 20_000

/** 与 memory.ts 同一套特征哈希（中文二元组 + 英文词）。 */
function hashEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIM).fill(0)
  const normalized = String(text ?? '').toLowerCase()
  const tokens: string[] = []
  for (const match of normalized.matchAll(/[a-z0-9_]{2,}/g)) tokens.push(match[0])
  const han = normalized.replace(/[^\p{Script=Han}]/gu, ' ')
  for (const segment of han.split(/\s+/u)) {
    if (segment.length === 0) continue
    if (segment.length === 1) tokens.push(segment)
    for (let index = 0; index < segment.length - 1; index += 1) tokens.push(segment.slice(index, index + 2))
  }
  for (const token of tokens) {
    let hash = 2166136261
    for (let index = 0; index < token.length; index += 1) {
      hash ^= token.charCodeAt(index)
      hash = Math.imul(hash, 16777619)
    }
    const index = Math.abs(hash) % EMBEDDING_DIM
    const sign = (hash & 0x80000000) === 0 ? 1 : -1
    vector[index] = (vector[index] as number) + sign
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  if (norm === 0) return vector
  return vector.map((value) => value / norm)
}

function cosine(a: number[], b: number[]): number {
  let dot = 0
  let na = 0
  let nb = 0
  for (let index = 0; index < a.length; index += 1) {
    dot += (a[index] as number) * (b[index] as number)
    na += (a[index] as number) ** 2
    nb += (b[index] as number) ** 2
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

const IGNORE_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.venv', 'venv', 'env', '__pycache__',
  '.mypy_cache', '.pytest_cache', '.ruff_cache', 'dist', 'build', 'target',
  '.idea', '.vscode', 'data', '_internal', 'vendor', '.next', '.nuxt', 'coverage',
])

const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt',
  '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift', '.scala',
  '.sh', '.bash', '.ps1', '.sql', '.html', '.htm', '.css', '.scss', '.less',
  '.json', '.yaml', '.yml', '.toml', '.md', '.mdx', '.vue', '.svelte', '.lua',
])

export interface IndexChunk {
  path: string
  startLine: number
  endLine: number
  text: string
  vector: number[]
}

export interface WorkspaceIndex {
  root: string
  builtAt: number
  /** 文件 → mtimeMs，用于增量更新。 */
  files: Record<string, number>
  chunks: IndexChunk[]
}

function indexFile(root: string): string {
  const hash = crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16)
  return path.join(ensureDataDir(), 'index', `${hash}.json`)
}

export function loadIndex(root: string): WorkspaceIndex | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexFile(root), 'utf8')) as WorkspaceIndex
    if (typeof parsed.root !== 'string' || !Array.isArray(parsed.chunks)) return undefined
    return parsed
  } catch {
    return undefined
  }
}

function chunkText(text: string): Array<{ startLine: number; endLine: number; text: string }> {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: Array<{ startLine: number; endLine: number; text: string }> = []
  for (let start = 0; start < lines.length; start += CHUNK_LINES - CHUNK_OVERLAP) {
    const end = Math.min(lines.length, start + CHUNK_LINES)
    const slice = lines.slice(start, end).join('\n')
    if (slice.trim().length > 0) out.push({ startLine: start + 1, endLine: end, text: slice })
    if (end >= lines.length) break
  }
  return out
}

function walk(root: string, out: string[], budget: { count: number }): void {
  if (budget.count <= 0) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (budget.count <= 0) return
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue
      walk(path.join(root, entry.name), out, budget)
      continue
    }
    if (!entry.isFile()) continue
    if (!TEXT_EXT.has(path.extname(entry.name).toLowerCase())) continue
    out.push(path.join(root, entry.name))
    budget.count -= 1
  }
}

export interface IndexResult {
  root: string
  files: number
  chunks: number
  durationMs: number
  truncated: boolean
}

/** 建立 / 增量更新索引。 */
export async function indexWorkspace(root: string): Promise<IndexResult> {
  const started = Date.now()
  const previous = loadIndex(root)
  const files: string[] = []
  const budget = { count: MAX_CHUNKS }
  walk(root, files, budget)
  const next: WorkspaceIndex = {
    root,
    builtAt: Date.now(),
    files: {},
    chunks: [],
  }
  let truncated = false
  for (const [index, file] of files.entries()) {
    // P2-35：每 50 个文件让出一次事件循环。之前整轮同步读文件，1 万文件
    // 的索引会把所有会话卡住。
    if (index > 0 && index % 50 === 0) await new Promise((resolve) => setImmediate(resolve))
    let stat: fs.Stats
    try {
      stat = fs.statSync(file)
    } catch {
      continue
    }
    const relative = path.relative(root, file).replace(/\\/g, '/')
    next.files[relative] = stat.mtimeMs
    // 增量：mtime 没变且旧索引里有，直接复用旧块。
    const cached = previous?.chunks.filter((chunk) => chunk.path === relative)
    if (cached !== undefined && cached.length > 0 && previous?.files[relative] === stat.mtimeMs) {
      next.chunks.push(...cached)
      continue
    }
    if (stat.size > MAX_FILE_BYTES) continue
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const chunk of chunkText(text)) {
      if (next.chunks.length >= MAX_CHUNKS) {
        truncated = true
        break
      }
      next.chunks.push({ path: relative, ...chunk, vector: hashEmbedding(chunk.text) })
    }
    if (truncated) break
  }
  safeAtomicWriteFileSync(indexFile(root), JSON.stringify(next), 'code-index')
  return {
    root,
    files: Object.keys(next.files).length,
    chunks: next.chunks.length,
    durationMs: Date.now() - started,
    truncated,
  }
}

export interface SearchHit {
  path: string
  startLine: number
  endLine: number
  score: number
  text: string
}

/** 语义检索；索引不存在时返回空结果（调用方应提示先 index_workspace）。 */
export function searchWorkspace(root: string, query: string, limit = 10): { hits: SearchHit[]; indexed: boolean } {
  const index = loadIndex(root)
  if (index === undefined || index.chunks.length === 0) return { hits: [], indexed: false }
  const vector = hashEmbedding(query)
  // 阈值 = max(0.1, 中位数 × 2)。
  //
  // 固定阈值在语料变大时会失效：256 维特征哈希的随机碰撞会让无关文本也有
  // ~0.03 的余弦，1 万文件时总会有个别碰撞超过 0.1。用中位数做相对阈值，
  // 语料越大、噪声底越高，阈值自动跟着抬。
  const scoredAll = index.chunks.map((chunk) => ({ chunk, score: cosine(vector, chunk.vector) }))
  const sorted = scoredAll.map((item) => item.score).sort((a, b) => a - b)
  const median = sorted.length === 0 ? 0 : sorted[Math.floor(sorted.length / 2)] ?? 0
  const threshold = Math.max(0.1, median * 2)
  const scored = scoredAll
    .filter((item) => item.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(50, limit)))
  return {
    indexed: true,
    hits: scored.map((item) => ({
      path: item.chunk.path,
      startLine: item.chunk.startLine,
      endLine: item.chunk.endLine,
      score: Number(item.score.toFixed(4)),
      text: item.chunk.text,
    })),
  }
}