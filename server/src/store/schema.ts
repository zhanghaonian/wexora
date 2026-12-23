/**
 * JSON 存储的 schema 版本与迁移（P5-5 第一阶段）。
 *
 * 之前所有 JSON 文件都没有版本号，字段改了只能靠「读的时候兼容旧形状」
 * （`memory.ts` 的 `migrateFact`、`skills.ts` 的 `migrateRecord` 就是这种）。
 * 字段一多，兼容代码会变成一团。
 *
 * 这里给每个持久化文件加 `_schemaVersion`，并提供一个迁移注册表：
 *
 *   migrateFile(file, [
 *     { from: 0, to: 1, run: (data) => ({ ...data, newField: null }) },
 *   ])
 *
 * 迁移是**纯函数链**：从当前版本一路跑到 `SCHEMA_VERSION`。任何一步抛错
 * 就保留原文件（不写回），避免把用户数据改坏。
 *
 * 为什么不上 SQLite：见 docs/GAP-ANALYSIS-...md 的 P5-5。数据量大的域
 * （会话事件 / 审计 / 用量）才值得迁；配置类 JSON 用版本化迁移更轻。
 */
import fs from 'node:fs'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

/** 当前 schema 版本。加字段时 +1，并在迁移表里补一条。 */
export const SCHEMA_VERSION = 1

export interface Migration {
  /** 起始版本（不含）。 */
  from: number
  /** 目标版本。 */
  to: number
  /** 迁移函数；返回新对象。 */
  run: (data: Record<string, unknown>) => Record<string, unknown>
}

export interface MigrateResult {
  /** 迁移后的数据。 */
  data: Record<string, unknown>
  /** 是否发生了迁移。 */
  migrated: boolean
  /** 迁移前的版本。 */
  fromVersion: number
  /** 迁移后的版本。 */
  toVersion: number
  /** 出错时的原因（此时 data 是原始数据，未写回）。 */
  error?: string
}

/**
 * 读文件 → 按版本链迁移 → 写回。
 *
 * 文件不存在时返回空对象（不创建文件，让调用方决定）。
 * 迁移失败时**不写回**，原样返回并带 `error`。
 */
export function migrateFile(
  file: string,
  migrations: readonly Migration[],
  empty: () => Record<string, unknown>,
): MigrateResult {
  let raw: Record<string, unknown>
  try {
    const text = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(text) as unknown
    raw = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : empty()
  } catch {
    return { data: empty(), migrated: false, fromVersion: 0, toVersion: 0 }
  }

  const fromVersion = typeof raw._schemaVersion === 'number' ? raw._schemaVersion : 0
  let current = fromVersion
  let data = raw
  const applied = [...migrations]
    .filter((item) => item.to > fromVersion)
    .sort((a, b) => a.from - b.from)

  for (const migration of applied) {
    if (migration.from !== current) {
      return {
        data: raw,
        migrated: false,
        fromVersion,
        toVersion: current,
        error: `迁移链断裂：期望 from=${current}，实际 from=${migration.from}`,
      }
    }
    try {
      data = migration.run(data)
    } catch (error) {
      return {
        data: raw,
        migrated: false,
        fromVersion,
        toVersion: current,
        error: error instanceof Error ? error.message : String(error),
      }
    }
    current = migration.to
  }

  if (current === fromVersion) {
    return { data: raw, migrated: false, fromVersion, toVersion: current }
  }

  const next = { ...data, _schemaVersion: current }
  safeAtomicWriteFileSync(file, JSON.stringify(next, null, 2), file)
  return { data: next, migrated: true, fromVersion, toVersion: current }
}

/** 给新文件写初始版本号（调用方在首次持久化时用）。 */
export function withSchemaVersion(data: Record<string, unknown>): Record<string, unknown> {
  return { ...data, _schemaVersion: SCHEMA_VERSION }
}