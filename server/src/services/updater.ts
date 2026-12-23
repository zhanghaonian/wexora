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
import { createHash } from 'node:crypto'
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

function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] =>
    value
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0)
  const left = parse(a)
  const right = parse(b)
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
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
      const response = await fetch(this.options.manifestUrl, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const manifest = (await response.json()) as UpdateManifest
      if (typeof manifest.version !== 'string' || typeof manifest.url !== 'string' || typeof manifest.sha256 !== 'string') {
        throw new Error('manifest 缺少 version / url / sha256')
      }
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
      fs.mkdirSync(this.cacheDir, { recursive: true })
      const target = path.join(this.cacheDir, `wexora-${manifest.version}.zip`)
      const part = `${target}.part`
      const received = fs.existsSync(part) ? fs.statSync(part).size : 0
      const response = await fetch(url, {
        headers: received > 0 ? { range: `bytes=${received}-` } : {},
        signal: AbortSignal.timeout(10 * 60_000),
      })
      if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`)
      const total = Number(response.headers.get('content-length') ?? 0) + received
      const file = fs.openSync(part, 'a')
      try {
        if (response.body === null) throw new Error('响应没有 body')
        const reader = response.body.getReader()
        let done = received
        for (;;) {
          const { done: finished, value } = await reader.read()
          if (finished) break
          fs.writeSync(file, value)
          done += value.length
          this.statusValue.progress = { received: done, total }
          onProgress?.(done, total)
        }
      } finally {
        fs.closeSync(file)
      }
      const hash = createHash('sha256').update(fs.readFileSync(part)).digest('hex')
      if (hash !== manifest.sha256) {
        fs.rmSync(part, { force: true })
        throw new Error(`SHA-256 校验失败：期望 ${manifest.sha256.slice(0, 12)}…，实际 ${hash.slice(0, 12)}…`)
      }
      fs.renameSync(part, target)
      this.statusValue.progress = undefined
      return { path: target, sha256: hash }
    } catch (error) {
      this.statusValue.error = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      this.statusValue.downloading = false
    }
  }

  /** 暂存：写 journal，标记 restartRequired。 */
  stage(downloaded: { path: string; sha256: string }): { version: string; path: string } {
    const version = this.statusValue.available?.version ?? 'unknown'
    const journal: Journal = { version, path: downloaded.path, sha256: downloaded.sha256, stagedAt: Date.now() }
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

export { compareVersions }
