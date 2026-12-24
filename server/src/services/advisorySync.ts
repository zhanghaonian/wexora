/**
 * P5-9：advisory 漏洞库自动同步。
 *
 * 背景：`scripts/import-advisories.mjs` 只能手动注入本地文件，企业镜像更新后
 * 必须人工复制。这里支持从企业镜像（HTTP(S)）或本地文件拉取，带 ETag 增量
 * 请求、结构校验、按 `package + affectedRange`（优先稳定 id）去重合并、原子
 * 写入，并记录 `advisories.meta.json` 供 `advisory.status` 与发布门禁使用。
 *
 * 失败绝不覆盖已有漏洞库：返回 `status: 'error'` + 原因，保留上一份可用数据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { parseAdvisories, type Advisory } from './sbom.js'

export interface AdvisorySyncMeta {
  /** 镜像地址或本地文件路径。 */
  source: string
  /** 最近一次成功同步时间（epoch ms）。 */
  syncedAt: number
  etag?: string
  total: number
  added: number
  updated: number
  /** 镜像未变化（304 / 内容一致）。 */
  unchanged?: boolean
}

export type AdvisorySyncStatus = 'updated' | 'up-to-date' | 'no-source' | 'error'

export interface AdvisorySyncResult extends AdvisorySyncMeta {
  status: AdvisorySyncStatus
  reason?: string
}

export interface AdvisorySyncOptions {
  source?: string
  /** 测试注入：默认 ensureDataDir()。 */
  dataDir?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  now?: number
  /** 忽略 ETag，强制拉取（发布门禁用）。 */
  force?: boolean
  /** 同步成功后回调（运行中的 SbomService 需要热更新内存副本）。 */
  onSynced?: (advisories: Advisory[]) => void
}

function files(dataDir: string | undefined): { advisories: string; meta: string } {
  const dir = dataDir ?? ensureDataDir()
  return {
    advisories: path.join(dir, 'advisories.json'),
    meta: path.join(dir, 'advisories.meta.json'),
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

export function readAdvisorySyncMeta(dataDir?: string): AdvisorySyncMeta | undefined {
  const raw = readJson(files(dataDir).meta)
  if (raw === null || typeof raw !== 'object') return undefined
  const row = raw as Partial<AdvisorySyncMeta>
  if (typeof row.source !== 'string' || typeof row.syncedAt !== 'number') return undefined
  return {
    source: row.source,
    syncedAt: row.syncedAt,
    ...(typeof row.etag === 'string' ? { etag: row.etag } : {}),
    total: typeof row.total === 'number' ? row.total : 0,
    added: typeof row.added === 'number' ? row.added : 0,
    updated: typeof row.updated === 'number' ? row.updated : 0,
    ...(row.unchanged === true ? { unchanged: true } : {}),
  }
}

/** 稳定去重键：优先真实 id，退回 package + affectedRange。 */
export function advisoryKey(advisory: Advisory): string {
  const autoId = /^adv-\d+$/.test(advisory.id)
  if (!autoId && advisory.id.length > 0) return `id:${advisory.id}`
  return `pkg:${advisory.package}@${advisory.affectedRange}`
}

export function mergeAdvisories(
  current: readonly Advisory[],
  incoming: readonly Advisory[],
): { rows: Advisory[]; added: number; updated: number } {
  const index = new Map<string, number>()
  const rows = [...current]
  current.forEach((item, i) => {
    const key = advisoryKey(item)
    if (!index.has(key)) index.set(key, i)
  })
  let added = 0
  let updated = 0
  for (const item of incoming) {
    const key = advisoryKey(item)
    const at = index.get(key)
    if (at === undefined) {
      index.set(key, rows.length)
      rows.push(item)
      added += 1
      continue
    }
    if (JSON.stringify(rows[at]) !== JSON.stringify(item)) {
      rows[at] = item
      updated += 1
    }
  }
  return { rows, added, updated }
}

function rawRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (raw !== null && typeof raw === 'object' && Array.isArray((raw as { advisories?: unknown[] }).advisories)) {
    return (raw as { advisories: unknown[] }).advisories
  }
  return []
}

async function readSource(
  source: string,
  options: Required<Pick<AdvisorySyncOptions, 'fetchImpl' | 'timeoutMs' | 'force'>>,
  etag: string | undefined,
): Promise<{ raw: unknown; etag?: string; notModified: boolean }> {
  const isUrl = /^https?:\/\//i.test(source)
  if (!isUrl) {
    const file = source.startsWith('file://') ? new URL(source) : undefined
    const target = file === undefined ? path.resolve(source) : fileURLToPath(file)
    if (!fs.existsSync(target)) throw new Error(`未找到 advisory 镜像文件：${target}`)
    return { raw: JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '')), notModified: false }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)
  try {
    const response = await options.fetchImpl(source, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...(etag === undefined || options.force ? {} : { 'if-none-match': etag }),
      },
      signal: controller.signal,
    })
    if (response.status === 304) return { raw: [], notModified: true }
    if (!response.ok) throw new Error(`advisory 镜像返回 HTTP ${response.status}`)
    const raw: unknown = await response.json()
    const nextEtag = response.headers.get('etag') ?? undefined
    return { raw, ...(nextEtag === undefined ? {} : { etag: nextEtag }), notModified: false }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 同步 advisory 漏洞库。任何失败都返回 `status: 'error'`，不覆盖现有数据。
 */
export async function syncAdvisories(options: AdvisorySyncOptions = {}): Promise<AdvisorySyncResult> {
  const source = (options.source ?? process.env.WEXORA_ADVISORY_MIRROR ?? '').trim()
  const now = options.now ?? Date.now()
  const paths = files(options.dataDir)
  if (source.length === 0) {
    return { status: 'no-source', source: '', syncedAt: now, total: 0, added: 0, updated: 0, reason: '未配置 WEXORA_ADVISORY_MIRROR' }
  }
  const previousMeta = readAdvisorySyncMeta(options.dataDir)
  const current = parseAdvisories(readJson(paths.advisories) ?? [])
  const fetchImpl = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (fetchImpl === undefined && /^https?:\/\//i.test(source)) {
    return { status: 'error', source, syncedAt: now, total: current.length, added: 0, updated: 0, reason: '当前运行时没有 fetch' }
  }
  let payload: { raw: unknown; etag?: string; notModified: boolean }
  try {
    payload = await readSource(
      source,
      { fetchImpl: fetchImpl as typeof fetch, timeoutMs: options.timeoutMs ?? 15_000, force: options.force === true },
      options.force === true ? undefined : previousMeta?.etag,
    )
  } catch (error) {
    return {
      status: 'error',
      source,
      syncedAt: now,
      total: current.length,
      added: 0,
      updated: 0,
      ...(previousMeta?.etag === undefined ? {} : { etag: previousMeta.etag }),
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  if (payload.notModified) {
    const meta: AdvisorySyncMeta = {
      source,
      syncedAt: now,
      ...((payload.etag ?? previousMeta?.etag) === undefined ? {} : { etag: payload.etag ?? previousMeta?.etag }),
      total: current.length,
      added: 0,
      updated: 0,
      unchanged: true,
    }
    safeAtomicWriteFileSync(paths.meta, JSON.stringify(meta, null, 2), 'advisories-meta')
    return { status: 'up-to-date', ...meta, reason: '镜像未变化（304）' }
  }
  const rows = rawRows(payload.raw)
  const incoming = parseAdvisories(payload.raw)
  if (rows.length > 0 && incoming.length === 0) {
    return {
      status: 'error',
      source,
      syncedAt: now,
      total: current.length,
      added: 0,
      updated: 0,
      reason: '镜像内容无法解析（每条至少需要 package 与 affectedRange）',
    }
  }
  const merged = mergeAdvisories(current, incoming)
  const meta: AdvisorySyncMeta = {
    source,
    syncedAt: now,
    ...(payload.etag === undefined ? {} : { etag: payload.etag }),
    total: merged.rows.length,
    added: merged.added,
    updated: merged.updated,
  }
  if (merged.added === 0 && merged.updated === 0) {
    safeAtomicWriteFileSync(paths.meta, JSON.stringify({ ...meta, unchanged: true }, null, 2), 'advisories-meta')
    return { status: 'up-to-date', ...meta, unchanged: true, reason: '内容一致' }
  }
  // 先写漏洞库再写 meta：meta 是「已生效」的提交点。
  const written = safeAtomicWriteFileSync(
    paths.advisories,
    JSON.stringify({ advisories: merged.rows }, null, 2),
    'advisories',
  )
  if (!written) {
    return { status: 'error', source, syncedAt: now, total: current.length, added: 0, updated: 0, reason: '写入 advisories.json 失败' }
  }
  safeAtomicWriteFileSync(paths.meta, JSON.stringify(meta, null, 2), 'advisories-meta')
  try {
    options.onSynced?.(merged.rows)
  } catch {
    /* 回调失败不影响已落盘的数据 */
  }
  return { status: 'updated', ...meta }
}

/** 轻量包装：给 RPC / 定时器共用，避免每次重新读环境变量。 */
export class AdvisorySyncService {
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight: Promise<AdvisorySyncResult> | undefined
  private last: AdvisorySyncResult | undefined

  constructor(private readonly options: AdvisorySyncOptions = {}) {}

  status(): { configured: boolean; source: string; intervalMs: number; last?: AdvisorySyncResult; meta?: AdvisorySyncMeta } {
    const source = (this.options.source ?? process.env.WEXORA_ADVISORY_MIRROR ?? '').trim()
    return {
      configured: source.length > 0,
      source,
      intervalMs: this.intervalMs(),
      ...(this.last === undefined ? {} : { last: this.last }),
      ...(readAdvisorySyncMeta(this.options.dataDir) === undefined ? {} : { meta: readAdvisorySyncMeta(this.options.dataDir) }),
    }
  }

  intervalMs(): number {
    const raw = Number(process.env.WEXORA_ADVISORY_SYNC_INTERVAL_MS ?? '')
    if (Number.isFinite(raw) && raw >= 60_000) return raw
    return 6 * 60 * 60 * 1000
  }

  sync(force = false): Promise<AdvisorySyncResult> {
    if (this.inFlight !== undefined) return this.inFlight
    this.inFlight = syncAdvisories({ ...this.options, force }).then(
      (result) => {
        this.last = result
        return result
      },
      (error: unknown) => {
        const result: AdvisorySyncResult = {
          status: 'error',
          source: (this.options.source ?? process.env.WEXORA_ADVISORY_MIRROR ?? '').trim(),
          syncedAt: Date.now(),
          total: 0,
          added: 0,
          updated: 0,
          reason: error instanceof Error ? error.message : String(error),
        }
        this.last = result
        return result
      },
    ).finally(() => {
      this.inFlight = undefined
    })
    return this.inFlight
  }

  /** 配置了镜像才启动；失败只记录，不抛出。 */
  start(): void {
    if (this.timer !== undefined) return
    if ((this.options.source ?? process.env.WEXORA_ADVISORY_MIRROR ?? '').trim().length === 0) return
    void this.sync()
    this.timer = setInterval(() => {
      void this.sync()
    }, this.intervalMs())
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}
