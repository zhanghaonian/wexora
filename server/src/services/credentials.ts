/**
 * credentials 域：凭据（密钥）存储。
 *
 * 对齐框架的 credentials wire 契约：
 *   - describe({ refs }) -> { configured, source?, writable }
 *   - set({ ref, value }) / unset({ ref })
 *
 * 凭据是「值唯一跨过 wire 的方向」：写入只进本机存储，describe 只回状态
 * 不含值。ref 采用 POSIX 环境变量名（`/^[A-Za-z_][A-Za-z0-9_]*$/`），
 * 与 settings 的 `apiKeyEnv` 引用一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { auditLog } from './audit.js'
import { loadOrCreateKey, resetKeyCache, storeKey } from './keyring.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface CredentialView {
  configured: boolean
  source?: string
  writable: boolean
}

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
/** 加密信封标记：老明文文件仍能读（兼容迁移），新写入一律加密。 */
const ENVELOPE_KEY = '__encrypted__'

function encryptValue(value: string, key: Buffer): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENVELOPE_KEY}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

function decryptValue(payload: string, key: Buffer): string | undefined {
  if (!payload.startsWith(`${ENVELOPE_KEY}:`)) return payload // 兼容老明文
  const parts = payload.split(':')
  if (parts.length !== 4) return undefined
  try {
    const iv = Buffer.from(parts[1] as string, 'base64')
    const tag = Buffer.from(parts[2] as string, 'base64')
    const data = Buffer.from(parts[3] as string, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}

export class CredentialsService {
  private readonly file = path.join(ensureDataDir(), 'credentials.json')
  /**
   * P5-7：DPAPI 主密钥懒加载。之前字段初始化时就调用 `loadOrCreateKey()`，
   * 每次启动都要起一次 powershell（~700ms），即使没有任何凭据。
   */
  private keyCache: Buffer | undefined
  private get key(): Buffer {
    if (this.keyCache === undefined) this.keyCache = loadOrCreateKey()
    return this.keyCache
  }
  private values: Record<string, string> = {}
  /** 记录每个 ref 的来源：wire（API 写入）/ env（环境变量）。 */
  private sources: Record<string, string> = {}

  constructor() {
    this.load()
  }

  /** 读取并解密落盘凭据；返回解密失败的 ref 列表（T-9 不再静默吞掉）。 */
  private load(): string[] {
    const failedRefs: string[] = []
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { values?: Record<string, string>; sources?: Record<string, string> }
      const values = parsed.values ?? {}
      this.values = {}
      this.sources = {}
      for (const [ref, payload] of Object.entries(values)) {
        const plain = decryptValue(typeof payload === 'string' ? payload : '', this.key)
        if (plain !== undefined) this.values[ref] = plain
        else failedRefs.push(ref)
      }
      this.sources = parsed.sources ?? {}
    } catch {
      this.values = {}
      this.sources = {}
    }
    if (failedRefs.length > 0) {
      console.warn(`[wexora-server] ${failedRefs.length} 项凭据解密失败（主密钥可能不匹配）：${failedRefs.join(', ')}`)
    }
    return failedRefs
  }

  /**
   * T-9：备份恢复后重载凭据。
   * 清掉凭据服务与 keyring 两层主密钥缓存，从磁盘重新读 DPAPI 信封与密文；
   * 返回 `failedRefs` 供备份服务显式报错。
   */
  reload(): { failedRefs: string[] } {
    this.keyCache = undefined
    resetKeyCache()
    const failedRefs = this.load()
    this.notifyReferenceUpdated()
    return { failedRefs }
  }

  private persist(): void {
    // env 来源的凭据不落盘：下次启动从环境重新种子，避免把环境变量固化进磁盘。
    const persistedValues: Record<string, string> = {}
    for (const [ref, value] of Object.entries(this.values)) {
      if (this.sources[ref] === 'env') continue
      persistedValues[ref] = encryptValue(value, this.key)
    }
    safeAtomicWriteFileSync(
      this.file,
      JSON.stringify({ values: persistedValues, sources: this.sources }),
      'credentials',
    )
  }

  private assertRef(ref: string): void {
    if (!REF_PATTERN.test(ref)) {
      throw new RpcFailure('credential-rejected', `invalid credential ref "${ref}"`, { ref })
    }
  }

  /** 环境变量作为凭据来源（api key 已导出时无需再写入）。 */
  seedFromEnvironment(names: readonly string[]): void {
    let changed = false
    for (const name of names) {
      if (!REF_PATTERN.test(name)) continue
      const value = process.env[name]
      if (value === undefined || value.length === 0) continue
      if (this.values[name] === undefined) {
        this.values[name] = value
        this.sources[name] = 'env'
        changed = true
      }
    }
    if (changed) this.persist()
  }

  describe(refs: readonly string[]): Record<string, CredentialView> {
    const result: Record<string, CredentialView> = {}
    for (const ref of refs) {
      const configured = typeof this.values[ref] === 'string' && (this.values[ref] as string).length > 0
      result[ref] = {
        configured,
        ...(this.sources[ref] === undefined ? {} : { source: this.sources[ref] as string }),
        writable: true,
      }
    }
    return result
  }

  set(ref: string, value: string): void {
    this.assertRef(ref)
    if (value.length === 0) throw new RpcFailure('credential-rejected', 'credential value must be non-empty', { ref })
    this.values[ref] = value
    this.sources[ref] = 'wire'
    this.persist()
    this.notifyReferenceUpdated()
    auditLog.record({ type: 'credential.set', actor: 'user', target: ref, outcome: 'ok' })
  }

  /** 凭据变化：模型页据此重算「已配置 / 缺密钥」徽标。 */
  private notifyReferenceUpdated(): void {
    eventBus.publishHost('host/remote-event', {
      type: 'host/remote-event',
      event: 'credentials/reference-updated',
      args: [],
    })
  }

  unset(ref: string): void {
    this.assertRef(ref)
    delete this.values[ref]
    delete this.sources[ref]
    this.persist()
    this.notifyReferenceUpdated()
    auditLog.record({ type: 'credential.unset', actor: 'user', target: ref, outcome: 'ok' })
  }

  /**
   * 轮换主密钥：生成新 key、重写 key 文件、用新 key 重新加密所有
   * wire 来源的凭据。env 来源不落盘，无需处理。
   *
   * 注意：轮换期间进程内 `values` 仍是明文，`persist()` 会用新 key 加密；
   * 旧 key 文件被覆盖后无法解密旧文件，所以先写新 key 再 persist 的顺序
   * 不能反过来（persist 失败时至少 key 文件与内存一致）。
   */
  rotateKey(): { rotated: true } {
    const next = randomBytes(32)
    // 走 keyring：优先 DPAPI 信封，不再把明文 key 写回 `.credential-key`。
    storeKey(next)
    this.keyCache = next
    this.persist()
    auditLog.record({ type: 'credential.key-rotated', actor: 'user', outcome: 'ok' })
    return { rotated: true }
  }

  /** 服务层解析凭据（LLM 调用用）。 */
  resolve(ref: string | undefined): string | undefined {
    if (ref === undefined) return undefined
    const value = this.values[ref]
    return value === undefined || value.length === 0 ? undefined : value
  }
}
