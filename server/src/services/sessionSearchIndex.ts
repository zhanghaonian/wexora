/**
 * G-7：跨会话全文倒排索引（纯 TypeScript，无原生 SQLite 依赖）。
 *
 * 为什么不用 node:sqlite FTS5：Electron 内置 Node 的 `node:sqlite` 是否编译了
 * FTS5 随发行版而变，打包后无法保证；倒排索引只存「词 → 会话 tf」，配合
 * SessionService 内存记录的精确子串复核（exact phrase filter），做到：
 *   - O(候选数) 召回而非全表扫描；
 *   - CJK 按 bigram + 单字索引，拉丁词按小写整词索引；
 *   - 查询词里的引号 / OR / NEAR / * 一律当作普通字符数据，不解析成语法；
 *   - 索引持久化到 `<dataDir>/index/session-search.json`，重启按 updatedAt
 *     增量重算变化会话；会话修改 / 回滚 / 删除通过 syncDirty 同步更新；
 *   - 索引可整体重建（`rebuild()`）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface IndexDocument {
  sessionId: string
  title: string
  bodies: string[]
  updatedAt: number
  workspaceId?: string
}

interface DocMeta {
  updatedAt: number
  title: string
  workspaceId?: string
}

/** 词元切分：拉丁数字整词 + CJK 连续段 unigram/bigram（去重后由调用方计 tf）。 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  const re = /[a-z0-9_]{2,}|[一-鿿]+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(lower)) !== null) {
    const part = m[0]
    if (part.charCodeAt(0) >= 0x4e00) {
      for (let i = 0; i < part.length; i += 1) {
        out.push(part[i]!)
        if (i + 1 < part.length) out.push(part.slice(i, i + 2))
      }
    } else {
      out.push(part)
    }
  }
  return out
}

export class SessionSearchIndex {
  /** token → sessionId → 词频（标题命中额外加权在 query 侧计算） */
  private postings = new Map<string, Map<string, number>>()
  /** 标题词元 → sessionId → 标题内词频（scope='title' 或标题加权用） */
  private titlePostings = new Map<string, Map<string, number>>()
  private readonly meta = new Map<string, DocMeta>()
  private readonly file = path.join(ensureDataDir(), 'index', 'session-search.json')
  private persistTimer: ReturnType<typeof setTimeout> | undefined

  constructor() {
    this.load()
  }

  updateDocument(doc: IndexDocument): void {
    this.removeFromPostings(doc.sessionId)
    const bodyTokens = tokenize(doc.bodies.join('\n'))
    const titleTokens = tokenize(doc.title)
    const tf = new Map<string, number>()
    for (const token of bodyTokens) tf.set(token, (tf.get(token) ?? 0) + 1)
    for (const token of titleTokens) tf.set(token, (tf.get(token) ?? 0) + 5)
    const titleTf = new Map<string, number>()
    for (const token of titleTokens) titleTf.set(token, (titleTf.get(token) ?? 0) + 1)
    for (const [token, count] of tf) {
      let map = this.postings.get(token)
      if (map === undefined) {
        map = new Map()
        this.postings.set(token, map)
      }
      map.set(doc.sessionId, count)
    }
    for (const [token, count] of titleTf) {
      let map = this.titlePostings.get(token)
      if (map === undefined) {
        map = new Map()
        this.titlePostings.set(token, map)
      }
      map.set(doc.sessionId, count)
    }
    this.meta.set(doc.sessionId, { updatedAt: doc.updatedAt, title: doc.title, workspaceId: doc.workspaceId })
    this.schedulePersist()
  }

  removeDocument(sessionId: string): void {
    if (!this.meta.has(sessionId)) return
    this.removeFromPostings(sessionId)
    this.meta.delete(sessionId)
    this.schedulePersist()
  }

  private removeFromPostings(sessionId: string): void {
    for (const [token, map] of this.postings) {
      map.delete(sessionId)
      if (map.size === 0) this.postings.delete(token)
    }
    for (const [token, map] of this.titlePostings) {
      map.delete(sessionId)
      if (map.size === 0) this.titlePostings.delete(token)
    }
  }

  /** 与当前会话集合做增量同步：返回更新条数。 */
  syncIncremental(docs: IndexDocument[], force = false): number {
    const alive = new Set(docs.map((d) => d.sessionId))
    for (const sid of [...this.meta.keys()]) {
      if (!alive.has(sid)) this.removeDocument(sid)
    }
    let updated = 0
    for (const doc of docs) {
      const prev = this.meta.get(doc.sessionId)
      if (force || prev === undefined || prev.updatedAt !== doc.updatedAt) {
        this.updateDocument(doc)
        updated += 1
      }
    }
    if (updated > 0) this.schedulePersist()
    return updated
  }

  /** 候选召回 + 词频打分（精确短语复核交给调用方在候选上做）。 */
  candidates(
    query: string,
    options: { scope?: 'title' | 'fulltext'; workspaceId?: string } = {},
  ): Array<{ sessionId: string; score: number }> {
    const tokens = [...new Set(tokenize(query))]
    const scope = options.scope ?? 'fulltext'
    const source = scope === 'title' ? this.titlePostings : this.postings
    const scores = new Map<string, number>()
    for (const token of tokens) {
      const map = source.get(token)
      if (map === undefined) continue
      for (const [sid, tf] of map) {
        if (options.workspaceId !== undefined && this.meta.get(sid)?.workspaceId !== options.workspaceId) continue
        scores.set(sid, (scores.get(sid) ?? 0) + tf)
      }
    }
    return [...scores].map(([sessionId, score]) => ({ sessionId, score }))
  }

  flush(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.persistNow()
  }

  private schedulePersist(): void {
    if (this.persistTimer !== undefined) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      this.persistNow()
    }, 300)
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref()
  }

  private persistNow(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const body = {
        version: 1,
        meta: Object.fromEntries(this.meta),
        postings: Object.fromEntries([...this.postings].map(([k, m]) => [k, Object.fromEntries(m)])),
        titlePostings: Object.fromEntries([...this.titlePostings].map(([k, m]) => [k, Object.fromEntries(m)])),
      }
      safeAtomicWriteFileSync(this.file, JSON.stringify(body), 'session-search-index')
    } catch {
      /* 索引可随时重建，写失败不影响主链路 */
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.file)) return
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as {
        version?: number
        meta?: Record<string, DocMeta>
        postings?: Record<string, Record<string, number>>
        titlePostings?: Record<string, Record<string, number>>
      }
      if (parsed.version !== 1) return
      for (const [sid, m] of Object.entries(parsed.meta ?? {})) this.meta.set(sid, m)
      for (const [token, obj] of Object.entries(parsed.postings ?? {})) {
        this.postings.set(token, new Map(Object.entries(obj)))
      }
      for (const [token, obj] of Object.entries(parsed.titlePostings ?? {})) {
        this.titlePostings.set(token, new Map(Object.entries(obj)))
      }
    } catch {
      /* 坏索引丢弃，syncIncremental / rebuild 会重建 */
    }
  }
}
