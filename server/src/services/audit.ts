/**
 * 审计日志：审批、权限变更、凭据、插件、MCP 等安全相关动作的追加式记录。
 *
 * 形态：`<dataDir>/audit.jsonl`，一行一个 JSON 对象，便于 `tail` / grep /
 * 后续接 SIEM。写入失败只打日志，不影响主流程（审计是旁路，不能因为磁盘
 * 满了让对话失败）。
 *
 * 轮换：超过 8MB 时改名为 `audit.jsonl.1`（覆盖上一份），新文件从头写。
 * 不做压缩，保持零依赖；P0 阶段足够。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { redactSecrets } from '../utils/redact.js'
import { loadOrCreateKey } from './keyring.js'
import { currentToolTrace } from './toolPermissions.js'

type ChainAlg = 'hmac-sha256' | 'sha256'

export interface AuditEntry {
  time: number
  type: string
  /** 相关会话（如果有）。 */
  sessionId?: string
  /** 动作主体：本地用户 / 模型 / 插件 id / MCP 服务器名。 */
  actor?: string
  /** 动作对象（工具名 / 插件 id / 服务器 id / 凭据 ref）。 */
  target?: string
  /** 结果：asked / allowed-once / rejected / ok / failed。 */
  outcome?: string
  /** 结构化细节（写入前统一脱敏，见 redactData）。 */
  data?: Record<string, unknown>
  /** 告警类记录：同一 type 在窗口内只落一条，避免刷屏。 */
  alert?: boolean
  /** C-11：RPC 关联 id（从 ALS 自动补齐，也可显式传入）。 */
  rpcId?: string | number
  /** C-11：回合编号。 */
  turn?: number
  /** C-11：子智能体 runId，可按 runId 检索一次委派的全部审计。 */
  runId?: string
  /** 链式序号（P0-6），从 1 开始单调递增。 */
  seq?: number
  /** 上一条记录的 hash；文件首条等于轮换时的 anchor。 */
  prev?: string
  /** 本条记录的哈希：sha256(prev + '\n' + canonical(entry 去掉 hash))。 */
  hash?: string
}

/** 链校验结果（P0-6）。 */
export interface AuditChainReport {
  ok: boolean
  /** 校验的记录条数。 */
  checked: number
  /** 断裂位置（1 起）；ok 时为 undefined。 */
  brokenAt?: number
  /** 断裂原因。 */
  reason?: string
  /** 当前链尾哈希。 */
  lastHash: string
  /** 轮换锚点（上一次轮换时的链尾）。 */
  anchor: string
  /** 轮换文件（`audit.jsonl.1`）的内部链是否自洽。 */
  rotatedOk: boolean
  rotatedChecked: number
  /** 当前链使用的算法（T-7：默认 HMAC-SHA256）。 */
  alg?: ChainAlg
  /** 坏行（JSON 解析失败）条数（T-14）。 */
  malformed?: number
}

const MAX_BYTES = (() => {
  const raw = Number(process.env.WEXORA_AUDIT_MAX_BYTES)
  return Number.isFinite(raw) && raw > 0 ? raw : 8 * 1024 * 1024
})()
/** 告警去重窗口。 */
const ALERT_WINDOW_MS = 5 * 60_000
/** 单字段最长保留。 */
const MAX_FIELD_CHARS = 500

/** 这些 key 的值一律不打明文。 */
const SECRET_KEY = /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|authorization|cookie|session[_-]?key/i
/** 这些 key 的值做加盐哈希（可关联、不可读）。 */
const HASH_KEY = /path|file|dir|cwd|root|url|uri|ip|host|user|email|name/i
/** 字符串里常见的密钥形态。 */
const INLINE_AUTH = /(authorization\s*[=:]\s*)(?:[A-Za-z]+\s+)?([^\s,;"']+)/gi
const INLINE_SECRET = /((?:token|secret|password|passwd|api[_-]?key)\s*[=:]\s*)([^\s,;]+)/gi
const INLINE_BEARER = /\b(Bearer\s+)[^\s,;]+/gi

let salt: Buffer | undefined

/** 审计脱敏盐：每安装一份，只用于哈希，不参与加密。 */
function auditSalt(): Buffer {
  if (salt !== undefined) return salt
  const file = path.join(ensureDataDir(), 'audit.salt')
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      salt = Buffer.from(existing, 'hex')
      return salt
    }
  } catch {
    /* 首次运行 */
  }
  salt = randomBytes(32)
  try {
    fs.writeFileSync(file, salt.toString('hex'), { mode: 0o600 })
  } catch {
    /* 只读目录：用进程内盐，重启后哈希不可关联，可接受 */
  }
  return salt
}

function hashValue(value: string): string {
  return createHash('sha256').update(auditSalt()).update(value).digest('hex').slice(0, 16)
}

function redactString(value: string): string {
  // T-8：先过值级高置信度密钥规则（sk-* / ghp_ / AKIA / JWT / PEM 等，不依赖键名），
  // 这样 env: { MY_KEY: 'sk-...' }、JSON 字符串 bodyTemplate 里的裸密钥也不会漏网。
  const text = redactSecrets(value)
    .replace(INLINE_AUTH, '$1[redacted]')
    .replace(INLINE_BEARER, '$1[redacted]')
    .replace(INLINE_SECRET, '$1[redacted]')
  return text.length > MAX_FIELD_CHARS ? `${text.slice(0, MAX_FIELD_CHARS)}…` : text
}

function redactValue(key: string, value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (SECRET_KEY.test(key)) return '[redacted]'
  if (typeof value === 'string') {
    if (HASH_KEY.test(key)) return hashValue(value)
    return redactString(value)
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(key, item))
  if (typeof value === 'object') return redactData(value as Record<string, unknown>)
  return String(value)
}

/** 递归脱敏 `data` 字段；写入审计前调用。 */
export function redactData(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    out[key] = redactValue(key, value)
  }
  return out
}

// ------------------------------------------------------------ 哈希链（P0-6）

/**
 * 规范化 JSON：键名排序，保证同一对象每次序列化结果一致。
 * 链校验必须能重算出写入时的字节，否则任何字段顺序变化都会被误判为篡改。
 */
function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

let chainKeyCache: Buffer | undefined

/** T-7：链 HMAC 密钥由 keyring DPAPI 主密钥派生（与凭据加密域分离）。 */
function auditChainKey(): Buffer {
  if (chainKeyCache === undefined) {
    chainKeyCache = createHmac('sha256', loadOrCreateKey()).update('wexora-audit-chain-v2').digest()
  }
  return chainKeyCache
}

/** 计算一条记录的链哈希（不含 hash 字段本身）；T-7 起默认 HMAC-SHA256。 */
function chainHash(prev: string, entry: Omit<AuditEntry, 'hash'>, alg: ChainAlg = 'hmac-sha256'): string {
  const body = JSON.stringify(canonicalize(entry))
  if (alg === 'sha256') return createHash('sha256').update(`${prev}\n${body}`, 'utf8').digest('hex')
  return createHmac('sha256', auditChainKey()).update(`${prev}\n${body}`, 'utf8').digest('hex')
}

/** T-7：保护 audit.chain.json 状态本身不被同步改写（删尾 / 改 lastHash）。 */
function chainStateMac(seq: number, lastHash: string, anchor: string, alg: ChainAlg, rotatedAlg: ChainAlg): string {
  return createHmac('sha256', auditChainKey())
    .update(`chain-state:${seq}:${lastHash}:${anchor}:${alg}:${rotatedAlg}`, 'utf8')
    .digest('hex')
}

export class AuditLog {
  private readonly file = path.join(ensureDataDir(), 'audit.jsonl')
  private readonly rotatedFile = `${this.file}.1`
  /** 链状态：跨重启、跨轮换延续。 */
  private readonly chainFile = path.join(ensureDataDir(), 'audit.chain.json')
  private readonly lastAlert = new Map<string, number>()
  private seq = 0
  private lastHash = ''
  /** 上一次轮换时的链尾；当前文件的首条 `prev` 应等于它。 */
  private anchor = ''
  private chainLoaded = false
  private alg: ChainAlg = 'hmac-sha256'
  private rotatedAlg: ChainAlg = 'hmac-sha256'
  /** 一旦检出链状态 MAC 不匹配，本进程内保持告警（不被后续 record 静默洗白）。 */
  private chainStateTampered = false

  private loadChain(): void {
    if (this.chainLoaded) return
    this.chainLoaded = true
    try {
      const parsed = JSON.parse(fs.readFileSync(this.chainFile, 'utf8')) as {
        seq?: number
        lastHash?: string
        anchor?: string
        alg?: ChainAlg
        rotatedAlg?: ChainAlg
        mac?: string
      }
      this.seq = typeof parsed.seq === 'number' && parsed.seq > 0 ? parsed.seq : 0
      this.lastHash = typeof parsed.lastHash === 'string' ? parsed.lastHash : ''
      this.anchor = typeof parsed.anchor === 'string' ? parsed.anchor : ''
      if (parsed.alg === 'hmac-sha256') {
        this.alg = 'hmac-sha256'
        this.rotatedAlg = parsed.rotatedAlg === 'sha256' ? 'sha256' : 'hmac-sha256'
        if (parsed.mac !== chainStateMac(this.seq, this.lastHash, this.anchor, this.alg, this.rotatedAlg)) {
          this.chainStateTampered = true
        }
      } else {
        // T-7 一次性迁移：旧的裸 sha256 链重算为 HMAC 链（沿用 anchor 作为当前文件起点）。
        this.migrateLegacyChain()
      }
    } catch {
      // 首次运行：从空链开始。
      this.seq = 0
      this.lastHash = ''
      this.anchor = ''
      this.alg = 'hmac-sha256'
      this.rotatedAlg = 'hmac-sha256'
      // 若链状态文件不存在但日志里已有记录，verify 会从 prev='' 起报链断，不会误判通过。
    }
  }

  private migrateLegacyChain(): void {
    const current = this.readEntries(this.file)
    let prev = this.anchor
    if (current.malformed === 0 && current.entries.length > 0) {
      const rewritten = current.entries.map((entry) => {
        const { hash: _ignored, ...rest } = entry
        const body: Omit<AuditEntry, 'hash'> = { ...rest, prev }
        const hash = chainHash(prev, body, 'hmac-sha256')
        prev = hash
        return { ...body, hash }
      })
      safeAtomicWriteFileSync(this.file, `${rewritten.map((item) => JSON.stringify(item)).join('\n')}\n`, 'audit.jsonl')
      this.lastHash = prev
    }
    this.alg = 'hmac-sha256'
    this.rotatedAlg = fs.existsSync(this.rotatedFile) ? 'sha256' : 'hmac-sha256'
    this.persistChain()
  }

  private persistChain(): void {
    safeAtomicWriteFileSync(
      this.chainFile,
      JSON.stringify({
        seq: this.seq,
        lastHash: this.lastHash,
        anchor: this.anchor,
        alg: this.alg,
        rotatedAlg: this.rotatedAlg,
        mac: chainStateMac(this.seq, this.lastHash, this.anchor, this.alg, this.rotatedAlg),
      }),
      'audit.chain.json',
    )
  }

  /** 追加一条审计记录；失败静默（只 console.error）。 */
  record(entry: Omit<AuditEntry, 'time'> & { time?: number }): void {
    const time = entry.time ?? Date.now()
    // 告警去重：同一 type 在窗口内只落一条。
    if (entry.alert === true) {
      const last = this.lastAlert.get(entry.type) ?? 0
      if (time - last < ALERT_WINDOW_MS) return
      this.lastAlert.set(entry.type, time)
    }
    this.loadChain()
    const data = entry.data === undefined ? undefined : redactData(entry.data)
    const prev = this.lastHash
    this.seq += 1
    const trace = currentToolTrace()
    const body: Omit<AuditEntry, 'hash'> = {
      ...entry,
      ...(entry.rpcId === undefined && trace.rpcId !== undefined ? { rpcId: trace.rpcId } : {}),
      ...(entry.turn === undefined && trace.turn !== undefined ? { turn: trace.turn } : {}),
      ...(entry.runId === undefined && trace.runId !== undefined ? { runId: trace.runId } : {}),
      data,
      time,
      seq: this.seq,
      prev,
    }
    const hash = chainHash(prev, body, this.alg)
    const line = JSON.stringify({ ...body, hash })
    try {
      let size = 0
      try {
        size = fs.statSync(this.file).size
      } catch {
        size = 0
      }
      if (size + line.length + 1 > MAX_BYTES) {
        try {
          fs.renameSync(this.file, this.rotatedFile)
          // 轮换锚点：新文件的首条 prev 应等于旧文件尾哈希。
          this.anchor = this.lastHash
          this.rotatedAlg = this.alg
        } catch {
          /* 目标被占用时直接截断，避免审计停摆 */
          try {
            fs.writeFileSync(this.file, '', 'utf8')
            this.anchor = this.lastHash
          } catch {
            /* ignore */
          }
        }
      }
      fs.appendFileSync(this.file, `${line}\n`, 'utf8')
      this.lastHash = hash
      this.persistChain()
    } catch (error) {
      console.error('[wexora-server] 审计日志写入失败：', error)
    }
  }

  /**
   * 校验哈希链（P0-6）。
   *
   * 当前文件：从 `anchor` 起逐条重算，任何一条被改都会算出不同 hash。
   * 轮换文件：只能校验内部自洽（第 2 条起 prev === 上一条 hash），
   * 并确认其尾哈希等于当前 anchor——这样两段是连在一起的。
   */
  verify(): AuditChainReport {
    this.loadChain()
    const current = this.readEntries(this.file)
    const report: AuditChainReport = {
      ok: true,
      checked: 0,
      lastHash: this.lastHash,
      anchor: this.anchor,
      rotatedOk: true,
      rotatedChecked: 0,
      alg: this.alg,
    }
    if (this.chainStateTampered) {
      report.ok = false
      report.reason = '链状态文件 MAC 校验失败（audit.chain.json 被篡改）'
      return report
    }
    if (current.malformed > 0) {
      report.ok = false
      report.malformed = current.malformed
      report.reason = `审计文件存在 ${current.malformed} 行损坏记录（可能被截断或篡改）`
      return report
    }
    // T-14：文件被清空但链状态显示已有记录时，必须判失败而不是「校验 0 条通过」。
    if (current.entries.length === 0 && this.seq > 0) {
      report.ok = false
      report.reason = `审计文件为空但链状态显示已有 ${this.seq} 条记录`
      return report
    }
    let prev = this.anchor
    for (let index = 0; index < current.entries.length; index += 1) {
      const entry = current.entries[index] as AuditEntry
      report.checked += 1
      if (entry.hash === undefined || entry.prev === undefined) {
        report.ok = false
        report.brokenAt = index + 1
        report.reason = '记录缺少 prev / hash 字段'
        return report
      }
      if (entry.prev !== prev) {
        report.ok = false
        report.brokenAt = index + 1
        report.reason = `prev 不匹配（期望 ${prev.slice(0, 12)}…，实际 ${entry.prev.slice(0, 12)}…）`
        return report
      }
      const { hash: _ignored, ...rest } = entry
      if (chainHash(entry.prev, rest, this.alg) !== entry.hash) {
        report.ok = false
        report.brokenAt = index + 1
        report.reason = '内容哈希不匹配（记录被修改）'
        return report
      }
      prev = entry.hash
    }
    if (current.entries.length > 0 && prev !== this.lastHash) {
      report.ok = false
      report.reason = '链尾与持久化的 lastHash 不一致（文件被截断或替换）'
      return report
    }

    // 轮换文件：内部自洽 + 尾哈希等于 anchor。
    const rotated = this.readEntries(this.rotatedFile)
    if (rotated.malformed > 0) {
      report.rotatedOk = false
      report.ok = false
      report.malformed = rotated.malformed
      report.reason = `轮换文件存在 ${rotated.malformed} 行损坏记录`
      return report
    }
    if (rotated.entries.length > 0) {
      for (let index = 1; index < rotated.entries.length; index += 1) {
        report.rotatedChecked += 1
        const entry = rotated.entries[index] as AuditEntry
        const previous = rotated.entries[index - 1] as AuditEntry
        if (entry.prev !== previous.hash) {
          report.rotatedOk = false
          report.ok = false
          report.reason = `轮换文件第 ${index + 1} 条 prev 不匹配`
          return report
        }
        const { hash: _ignored, ...rest } = entry
        if (entry.hash === undefined || chainHash(entry.prev ?? '', rest, this.rotatedAlg) !== entry.hash) {
          report.rotatedOk = false
          report.ok = false
          report.reason = `轮换文件第 ${index + 1} 条内容哈希不匹配`
          return report
        }
      }
      const tail = rotated.entries[rotated.entries.length - 1] as AuditEntry
      if (tail.hash !== this.anchor) {
        report.rotatedOk = false
        report.ok = false
        report.reason = '轮换文件尾哈希与 anchor 不一致（两段链未衔接）'
        return report
      }
    }
    return report
  }

  private readEntries(file: string): { entries: AuditEntry[]; malformed: number } {
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return { entries: [], malformed: 0 }
    }
    const out: AuditEntry[] = []
    let malformed = 0
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) malformed += 1
        else out.push(parsed as AuditEntry)
      } catch {
        malformed += 1
      }
    }
    return { entries: out, malformed }
  }

  /** 读最近 limit 条（按时间倒序）；type 为空表示全部。 */
  list(limit = 200, type?: string, runId?: string): AuditEntry[] {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    const lines = text.split('\n')
    const out: AuditEntry[] = []
    for (let index = lines.length - 1; index >= 0 && out.length < limit; index -= 1) {
      const line = lines[index]?.trim()
      if (line === undefined || line.length === 0) continue
      try {
        const entry = JSON.parse(line) as AuditEntry
        if (type !== undefined && type.length > 0) {
          // 以 `.` 结尾按前缀过滤（UI 的 `approval.*` / `plugin.*` 分组）。
          const matched = type.endsWith('.') ? entry.type.startsWith(type) : entry.type === type
          if (!matched) continue
        }
        if (runId !== undefined && runId.length > 0 && entry.runId !== runId) continue
        out.push(entry)
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out
  }

  /** 审计摘要（P9-10）：按类型 / 结果统计。 */
  summary(): {
    total: number
    byType: Array<{ type: string; count: number }>
    byOutcome: Array<{ outcome: string; count: number }>
    last24h: number
  } {
    const entries = this.list(10_000)
    const byType = new Map<string, number>()
    const byOutcome = new Map<string, number>()
    let last24h = 0
    const dayAgo = Date.now() - 24 * 3600_000
    for (const entry of entries) {
      byType.set(entry.type, (byType.get(entry.type) ?? 0) + 1)
      const outcome = entry.outcome ?? 'unknown'
      byOutcome.set(outcome, (byOutcome.get(outcome) ?? 0) + 1)
      if (entry.time >= dayAgo) last24h += 1
    }
    return {
      total: entries.length,
      byType: [...byType.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
      byOutcome: [...byOutcome.entries()].map(([outcome, count]) => ({ outcome, count })).sort((a, b) => b.count - a.count),
      last24h,
    }
  }

  /** 导出原始 JSONL（给 `audit.export` / 运维用）。 */
  export(): string {
    try {
      return fs.readFileSync(this.file, 'utf8')
    } catch {
      return ''
    }
  }

  /** 导出原文 + 链校验结果（P0-6）：导出即可判断日志是否被改过。 */
  exportWithChain(): { text: string; chain: AuditChainReport } {
    return { text: this.export(), chain: this.verify() }
  }
}

export const auditLog = new AuditLog()
