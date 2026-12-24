/**
 * settings 域：分层设置文档。
 *
 * 对齐框架的 settings 命名空间视图（`settingsNamespaceViewSchema`）：
 *   { ns, schema, value, base?, user?, applies, secrets, revision }
 * `value` 是 `base`（默认层）与 `user`（用户层）的深合并；写入只落 `user`，
 * 读取时合并，这样删除用户条目即回到默认。
 *
 * 持久化：每个 namespace 一个 JSON 文件，见 `data/settings/<ns>.json`。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataFile, ensureDataDir } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface SettingsSecretView {
  path: string[]
  set: boolean
}

export interface SettingsNamespaceView {
  ns: string
  schema: unknown
  value: unknown
  base?: unknown
  user?: unknown
  applies: 'live' | 'restart'
  secrets: SettingsSecretView[]
  revision: number
}

/** 命名空间声明：schema 供配置面渲染，base 是默认层，secretPaths 标记脱敏点。 */
export interface NamespaceSpec {
  ns: string
  schema: unknown
  base?: unknown
  applies?: 'live' | 'restart'
  /** 这些路径上的值视为秘密（仅标记，真实密钥在 credentials 域）。 */
  secretPaths?: string[][]
}

/** 一个 namespace 的持久化体。 */
interface NamespaceRecord {
  user: unknown
  revision: number
}

export class SettingsService {
  private readonly specs = new Map<string, NamespaceSpec>()
  private readonly records = new Map<string, NamespaceRecord>()

  constructor() {
    this.loadAll()
  }

  /** 注册一个命名空间（必须在首次读取前调用）。 */
  register(spec: NamespaceSpec): void {
    this.specs.set(spec.ns, spec)
  }

  /** 注销命名空间（插件卸载时撤掉 contributes.settings 注册的 schema）。 */
  unregister(ns: string): void {
    this.specs.delete(ns)
  }

  private file(ns: string): string {
    const safe = ns.replace(/[^A-Za-z0-9._-]+/g, '_')
    return path.join(ensureDataDir(), 'settings', `${safe}.json`)
  }

  private loadAll(): void {
    const dir = path.join(ensureDataDir(), 'settings')
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue
      try {
        const raw = fs.readFileSync(path.join(dir, entry), 'utf8')
        const parsed = JSON.parse(raw) as NamespaceRecord
        const ns = entry.slice(0, -'.json'.length)
        this.records.set(ns, { user: parsed.user ?? {}, revision: parsed.revision ?? 0 })
      } catch {
        /* 单个损坏文件跳过，不影响其余命名空间 */
      }
    }
  }

  private record(ns: string): NamespaceRecord {
    let record = this.records.get(ns)
    if (record === undefined) {
      record = { user: {}, revision: 0 }
      this.records.set(ns, record)
    }
    return record
  }

  private persist(ns: string, record: NamespaceRecord): void {
    safeAtomicWriteFileSync(this.file(ns), JSON.stringify(record), `settings:${ns}`)
  }

  /** 深合并：source 覆盖 target（数组整体替换）。 */
  private merge(target: unknown, source: unknown): unknown {
    if (Array.isArray(source)) return structuredClone(source)
    if (isPlainObject(source)) {
      const base = isPlainObject(target) ? { ...target } : {}
      for (const [key, value] of Object.entries(source)) {
        // 设置文档来自客户端：跳过原型键，避免 `base[key] = ...` 触发
        // `__proto__` setter 改掉设置对象的原型。
        if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue
        if (value === null) {
          delete base[key]
          continue
        }
        base[key] = this.merge(base[key], value)
      }
      return base
    }
    return structuredClone(source)
  }

  /** 按路径取值；不存在返回 undefined。 */
  getAt(root: unknown, path: readonly string[]): unknown {
    let node = root
    for (const key of path) {
      if (!isPlainObject(node)) return undefined
      node = node[key]
    }
    return node
  }

  /** 按路径写值（set）/ 删除（unset），返回新对象。 */
  private applyPath(current: unknown, path: readonly string[], op: 'set' | 'unset', value?: unknown): unknown {
    if (path.length === 0) {
      if (op === 'unset') return {}
      return isPlainObject(value) ? this.merge({}, value) : value
    }
    const key = path[0] as string
    const rest = path.slice(1)
    const parent = isPlainObject(current) ? current : {}
    if (op === 'unset') {
      const next = { ...parent }
      delete next[key]
      return next
    }
    return { ...parent, [key]: this.applyPath(parent[key], rest, op, value) }
  }

  /** 计算 namespace 的 secrets 视图。 */
  private secretsOf(spec: NamespaceSpec, value: unknown): SettingsSecretView[] {
    const paths = spec.secretPaths ?? []
    return paths.map((p) => ({ path: [...p], set: this.getAt(value, p) !== undefined }))
  }

  view(ns: string): SettingsNamespaceView {
    const spec = this.specs.get(ns)
    const record = this.record(ns)
    const base = spec?.base
    const value = base === undefined ? record.user : this.merge(base, record.user)
    return {
      ns,
      schema: spec?.schema ?? {},
      value,
      ...(base === undefined ? {} : { base: structuredClone(base) }),
      user: structuredClone(record.user),
      applies: spec?.applies ?? 'live',
      secrets: this.secretsOf(spec ?? { ns, schema: {} }, value),
      revision: record.revision,
    }
  }

  describe(): { writable: boolean; hasDocument: boolean; namespaces: SettingsNamespaceView[] } {
    const namespaces = [...this.specs.keys()].map((ns) => this.view(ns))
    return { writable: true, hasDocument: true, namespaces }
  }

  private checkRevision(ns: string, expectedRevision: number | undefined): void {
    if (expectedRevision === undefined) return
    const record = this.record(ns)
    if (record.revision !== expectedRevision) {
      throw new RpcFailure(
        'settings-conflict',
        `namespace "${ns}" revision ${record.revision} ≠ expected ${expectedRevision}`,
        { ns, expected: expectedRevision ?? record.revision, actual: record.revision },
      )
    }
  }

  mutate(ns: string, ops: Array<{ op: 'set' | 'unset'; path: string[]; value?: unknown }>, expectedRevision?: number): SettingsNamespaceView {
    const spec = this.specs.get(ns)
    if (spec === undefined) throw new RpcFailure('settings-rejected', `unknown settings namespace "${ns}"`, { ns })
    this.checkRevision(ns, expectedRevision)
    const record = this.record(ns)
    let user = record.user
    for (const op of ops) {
      user = this.applyPath(user, op.path, op.op, op.value)
    }
    const next: NamespaceRecord = { user, revision: record.revision + 1 }
    this.records.set(ns, next)
    this.persist(ns, next)
    this.notifyDocumentUpdated()
    return this.view(ns)
  }

  /**
   * 通知客户端「设置文档变了」。
   *
   * 客户端的 settings 镜像是**远程浏览器**模式（`persistence: 'memory'`）：
   * `ensure()` 不会重读，只靠写回执（`acceptView`）和这一帧失效通知保持新鲜。
   * 模型页写的是 `connection.api.settings.mutate`（不过 settingsScope），
   * 少了这一帧，设置页/模型页会一直停在旧文档上 —— 添加完提供方不立刻出现。
   */
  private notifyDocumentUpdated(): void {
    eventBus.publishHost('host/remote-event', {
      type: 'host/remote-event',
      event: 'settings/document-updated',
      args: [],
    })
  }

  update(ns: string, patch: Record<string, unknown>, expectedRevision?: number): SettingsNamespaceView {
    return this.mutate(ns, [{ op: 'set', path: [], value: patch }], expectedRevision)
  }

  replace(ns: string, section: Record<string, unknown>, expectedRevision?: number): SettingsNamespaceView {
    return this.mutate(ns, [{ op: 'set', path: [], value: section }], expectedRevision)
  }

  /** 读取某命名空间合并后的值（服务层内部用）。 */
  value<T = unknown>(ns: string): T {
    return this.view(ns).value as T
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 供数据文件路径引用（避免未使用告警）。 */
export function settingsFilePath(ns: string): string {
  return dataFile(`${ns}.json`)
}
