/**
 * 自动更新（P3-1）。
 *
 * 对齐 FastPlan 的 `fastplan-updater`：
 *   - 版本检查：拉取远端 manifest（JSON），比较 semver；
 *   - 下载：流式下载 + SHA-256 校验 + 断点续传（`.part` 文件）；
 *   - 暂存：写入 `.update-journal`，记录 staged / committed；
 *   - 回滚：journal 存在时恢复上一版；
 *   - 强制更新：低于 `minVersion` 时禁止启动新会话。
 *
 * 实际替换 exe 需要壳侧配合（Electron 主进程 / 安装器）；服务端负责
 * 检查 / 下载 / 校验 / 暂存 / 回滚，`apply()` 只写 journal 并标记
 * `restartRequired`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, timingSafeEqual } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { auditLog } from './audit.js'

export interface UpdateManifest {
  version: string
  url: string
  sha256: string
  notes?: string
  minVersion?: string
  publishedAt?: number
}

export interface UpdateStatus {
  channel: string
  currentVersion: string
  checking: boolean
  downloading: boolean
  available?: { version: string; notes?: string; publishedAt?: number; minVersion?: string }
  progress?: { received: number; total: number }
  staged?: { version: string; path: string; sha256: string }
  error?: string
  lastCheckedAt?: number
  restartRequired?: boolean
}

interface Journal {
  version: string
  path: string
  sha256: string
  stagedAt: number
  committed?: boolean
}

const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function normalizeVersion(value: string): string {
  return value.trim().replace(/^v/i, '')
}

/** 符合 SemVer 优先级：正式版高于同号预发布版（1.0.0-beta.1 < 1.0.0）。 */
function compareVersions(a: string, b: string): number {
  const parse = (value: string): { core: number[]; pre: string[] | null } => {
    const cleaned = normalizeVersion(value).split('+')[0]
    const dash = cleaned.indexOf('-')
    const coreText = dash >= 0 ? cleaned.slice(0, dash) : cleaned
    const preText = dash >= 0 ? cleaned.slice(dash + 1) : ''
    const core = coreText.split('.').slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
    while (core.length < 3) core.push(0)
    return { core, pre: dash >= 0 && preText.length > 0 ? preText.split('.') : null }
  }
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (diff !== 0) return diff
  }
  if (left.pre === null && right.pre === null) return 0
  if (left.pre === null) return 1
  if (right.pre === null) return -1
  const len = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < len; i += 1) {
    const l = left.pre[i]
    const r = right.pre[i]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const ln = /^\d+$/.test(l)
    const rn = /^\d+$/.test(r)
    if (ln && rn) return Number.parseInt(l, 10) - Number.parseInt(r, 10)
    if (ln) return -1
    if (rn) return 1
    return l < r ? -1 : 1
  }
  return 0
}

function assertHttpUrl(raw: string, label: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${label} 不是合法 URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} 仅允许 http/https（收到 ${url.protocol}）`)
  }
  return url
}

async function sha256File(filePath: string): Promise<string> {
  // 流式哈希，避免 readFileSync 在 ~150MB 包上同步阻塞整个服务端事件循环。
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
}

function sha256Matches(actualHex: string, expectedHex: string): boolean {
  const expected = expectedHex.trim().toLowerCase()
  const actual = actualHex.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected) || actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
}

export class Updater {
  private readonly journalFile = path.join(ensureDataDir(), '.update-journal')
  private readonly cacheDir = path.join(ensureDataDir(), 'updates')
  private statusValue: UpdateStatus
  /** 最近一次检查拿到的完整 manifest（含 sha256 / url）。 */
  private manifest: UpdateManifest | undefined

  constructor(private readonly options: { version: string; manifestUrl?: string; channel?: string }) {
    this.statusValue = {
      channel: options.channel ?? 'stable',
      currentVersion: options.version,
      checking: false,
      downloading: false,
    }
    const journal = this.readJournal()
    if (journal !== undefined) {
      this.statusValue.staged = { version: journal.version, path: journal.path, sha256: journal.sha256 }
      this.statusValue.restartRequired = true
    }
  }

  private readJournal(): Journal | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.journalFile, 'utf8')) as Journal
    } catch {
      return undefined
    }
  }

  status(): UpdateStatus {
    return { ...this.statusValue, ...(this.statusValue.progress === undefined ? {} : { progress: { ...this.statusValue.progress } }) }
  }

  /** 检查更新；失败只记状态，不抛飞（更新是旁路）。 */
  async check(): Promise<{ updateAvailable: boolean; manifest?: UpdateManifest }> {
    if (this.options.manifestUrl === undefined || this.options.manifestUrl.length === 0) {
      this.statusValue.error = '未配置更新源（WEXORA_UPDATE_URL）'
      return { updateAvailable: false }
    }
    this.statusValue.checking = true
    this.statusValue.error = undefined
    try {
      assertHttpUrl(this.options.manifestUrl, 'manifestUrl')
      const response = await fetch(this.options.manifestUrl, { signal: AbortSignal.timeout(10_000), redirect: 'follow' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const manifest = (await response.json()) as UpdateManifest
      if (typeof manifest.version !== 'string' || typeof manifest.url !== 'string' || typeof manifest.sha256 !== 'string') {
        throw new Error('manifest 缺少 version / url / sha256')
      }
      if (!VERSION_RE.test(manifest.version.trim())) throw new Error(`manifest version 非法：${manifest.version}`)
      assertHttpUrl(manifest.url, 'manifest.url')
      if (!/^[0-9a-fA-F]{64}$/.test(manifest.sha256.trim())) throw new Error('manifest sha256 必须是 64 位十六进制')
      this.statusValue.lastCheckedAt = Date.now()
      this.manifest = manifest
      const newer = compareVersions(manifest.version, this.options.version) > 0
      this.statusValue.available = newer
        ? {
            version: manifest.version,
            ...(manifest.notes === undefined ? {} : { notes: manifest.notes }),
            ...(manifest.publishedAt === undefined ? {} : { publishedAt: manifest.publishedAt }),
            ...(manifest.minVersion === undefined ? {} : { minVersion: manifest.minVersion }),
          }
        : undefined
      return { updateAvailable: newer, ...(newer ? { manifest } : {}) }
    } catch (error) {
      this.statusValue.error = error instanceof Error ? error.message : String(error)
      return { updateAvailable: false }
    } finally {
      this.statusValue.checking = false
    }
  }

  /** 低于 minVersion 时强制更新（禁止启动新会话）。 */
  isForced(): boolean {
    const minVersion = this.statusValue.available?.minVersion
    if (minVersion === undefined) return false
    return compareVersions(this.options.version, minVersion) < 0
  }

  /** 下载 + 校验；支持断点续传（`.part`）。 */
  async download(onProgress?: (received: number, total: number) => void): Promise<{ path: string; sha256: string }> {
    const manifest = this.manifest
    if (manifest === undefined) throw new Error('没有可下载的更新（先调用 update.check）')
    const url = manifest.url
    if (url.length === 0) throw new Error('更新源没有 url')
    this.statusValue.downloading = true
    this.statusValue.error = undefined
    try {
      assertHttpUrl(url, '更新包 url')
      fs.mkdirSync(this.cacheDir, { recursive: true })
      const target = path.join(this.cacheDir, `wexora-${normalizeVersion(manifest.version)}.zip`)
      const part = `${target}.part`

      // 目标文件已完整缓存时直接复用（重启后重复触发下载不必再拉一次）。
      if (fs.existsSync(target)) {
        const cachedHash = await sha256File(target)
        if (sha256Matches(cachedHash, manifest.sha256)) {
          this.statusValue.progress = undefined
          return { path: target, sha256: cachedHash }
        }
        fs.rmSync(target, { force: true })
      }

      // 最多尝试两次：若断点偏移超出文件导致 416，清空 .part 后整包重下。
      let lastError: unknown
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const priorSize = fs.existsSync(part) ? fs.statSync(part).size : 0
        try {
          await this.downloadAttempt(url, part, priorSize, onProgress)
          const hash = await sha256File(part)
          if (!sha256Matches(hash, manifest.sha256)) {
            fs.rmSync(part, { force: true })
            throw new Error(`SHA-256 校验失败：期望 ${manifest.sha256.slice(0, 12)}…，实际 ${hash.slice(0, 12)}…`)
          }
          fs.renameSync(part, target)
          this.statusValue.progress = undefined
          return { path: target, sha256: hash }
        } catch (error) {
          lastError = error
          if (error instanceof RangeNotSatisfiableError && attempt === 0) {
            fs.rmSync(part, { force: true })
            continue
          }
          throw error
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError))
    } catch (error) {
      this.statusValue.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      this.statusValue.downloading = false
    }
  }

  /** 单次下载请求：空闲超时 60s（慢速但持续有数据时不误杀），正确处理 206 续传 / 200 重下 / 416 偏移溢出。 */
  private async downloadAttempt(
    url: string,
    part: string,
    priorSize: number,
    onProgress?: (received: number, total: number) => void,
  ): Promise<void> {
    const controller = new AbortController()
    let idleTimer = setTimeout(() => controller.abort(), 60_000)
    const bumpIdle = (): void => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => controller.abort(), 60_000)
    }
    try {
      const response = await fetch(url, {
        headers: priorSize > 0 ? { range: `bytes=${priorSize}-` } : {},
        signal: controller.signal,
        redirect: 'follow',
      })
      bumpIdle()
      if (response.status === 416) throw new RangeNotSatisfiableError()
      if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`)
      // 关键：只有服务端回 206 才真正追加；若忽略 Range 回 200，必须截断重写，否则拼成损坏包。
      const resumed = response.status === 206 && priorSize > 0
      const startOffset = resumed ? priorSize : 0
      const contentLength = Number.parseInt(response.headers.get('content-length') ?? '0', 10) || 0
      const total = contentLength > 0 ? contentLength + startOffset : 0
      const file = fs.openSync(part, resumed ? 'a' : 'w')
      try {
        if (response.body === null) throw new Error('响应没有 body')
        const reader = response.body.getReader()
        let done = startOffset
        for (;;) {
          const { done: finished, value } = await reader.read()
          if (finished) break
          bumpIdle()
          fs.writeSync(file, value)
          done += value.length
          this.statusValue.progress = { received: done, total }
          onProgress?.(done, total)
        }
      } finally {
        fs.closeSync(file)
      }
    } finally {
      clearTimeout(idleTimer)
    }
  }

  /** 暂存：写 journal，标记 restartRequired。 */
  stage(downloaded: { path: string; sha256: string }): { version: string; path: string } {
    const version = this.statusValue.available?.version ?? 'unknown'
    if (version === 'unknown' || !VERSION_RE.test(version)) throw new Error('没有可暂存的已校验版本')
    const expectedPath = path.join(this.cacheDir, `wexora-${normalizeVersion(version)}.zip`)
    if (path.resolve(downloaded.path) !== path.resolve(expectedPath) || !fs.existsSync(expectedPath)) {
      throw new Error('暂存文件不在更新缓存目录或尚未完成下载')
    }
    const journal: Journal = { version, path: expectedPath, sha256: downloaded.sha256, stagedAt: Date.now() }
    safeAtomicWriteFileSync(this.journalFile, JSON.stringify(journal), 'update-journal')
    this.statusValue.staged = { version, path: downloaded.path, sha256: downloaded.sha256 }
    this.statusValue.restartRequired = true
    auditLog.record({ type: 'update.staged', actor: 'system', target: version, outcome: 'ok' })
    return { version, path: downloaded.path }
  }

  /** 标记已提交（壳侧替换完成后调用）。 */
  commit(): void {
    const journal = this.readJournal()
    if (journal === undefined) return
    safeAtomicWriteFileSync(this.journalFile, JSON.stringify({ ...journal, committed: true }), 'update-journal')
    this.statusValue.restartRequired = false
    this.statusValue.staged = undefined
    auditLog.record({ type: 'update.committed', actor: 'system', target: journal.version, outcome: 'ok' })
  }

  /** 回滚：删除暂存包与 journal。 */
  rollback(): { restored: boolean } {
    const journal = this.readJournal()
    if (journal === undefined) return { restored: false }
    try {
      fs.rmSync(journal.path, { force: true })
    } catch {
      /* ignore */
    }
    fs.rmSync(this.journalFile, { force: true })
    this.statusValue.staged = undefined
    this.statusValue.restartRequired = false
    auditLog.record({ type: 'update.rollback', actor: 'system', target: journal.version, outcome: 'ok' })
    return { restored: true }
  }
}

class RangeNotSatisfiableError extends Error {
  constructor() {
    super('HTTP 416')
    this.name = 'RangeNotSatisfiableError'
  }
}

export { compareVersions }
