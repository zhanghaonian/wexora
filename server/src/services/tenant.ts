/**
 * P5-7 / C-13：进程级租户数据空间 + 根级选择配置 + 配额。
 *
 * 每个租户一个后端进程（或重启切换）：数据落在 `<dataRoot>/tenants/<id>/`。
 * 租户选择持久化在**根级** `<dataRoot>/tenant.json`（不放进任何租户目录内，
 * 避免「读 settings 决定 dataDir」的鸡生蛋问题）；`WEXORA_TENANT_ID` 环境变量
 * 显式设置时优先级最高（便于多进程 / 测试隔离部署）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, dataRoot, ensureDataDir, isValidTenantId, readTenantConfig, tenantId, writeTenantConfig } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'

export interface TenantLimits {
  sessions?: number
  storageBytes?: number
}

export interface TenantInfo {
  /** 'default' 表示未启用租户命名空间。 */
  tenantId: string
  isolated: boolean
  root: string
  dataDir: string
  limits?: TenantLimits
  usage: { sessions: number; storageBytes: number }
}

export function tenantLimits(): TenantLimits {
  const limits = readTenantConfig().limits
  if (limits === null || typeof limits !== 'object') return {}
  const out: TenantLimits = {}
  if (typeof limits.sessions === 'number' && Number.isFinite(limits.sessions) && limits.sessions > 0) {
    out.sessions = Math.floor(limits.sessions)
  }
  if (typeof limits.storageBytes === 'number' && Number.isFinite(limits.storageBytes) && limits.storageBytes > 0) {
    out.storageBytes = Math.floor(limits.storageBytes)
  }
  return out
}

function directoryBytes(dir: string, budget = { files: 20_000 }): number {
  if (budget.files <= 0) return 0
  let total = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    if (budget.files <= 0) break
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      total += directoryBytes(full, budget)
    } else if (entry.isFile()) {
      budget.files -= 1
      try {
        total += fs.statSync(full).size
      } catch {
        /* ignore */
      }
    }
  }
  return total
}

export function tenantStorageBytes(): number {
  return directoryBytes(dataDir())
}

function tenantSessionCount(): number {
  const shardDir = path.join(dataDir(), 'sessions')
  try {
    const shardCount = fs.readdirSync(shardDir).filter((name) => name.endsWith('.json') && !name.endsWith('.archive.json')).length
    if (shardCount > 0) return shardCount
  } catch {
    /* fallback to sessions.json */
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir(), 'sessions.json'), 'utf8')) as { sessions?: unknown[] }
    return Array.isArray(parsed.sessions) ? parsed.sessions.length : 0
  } catch {
    return 0
  }
}

export function tenantInfo(): TenantInfo {
  const id = tenantId()
  const limits = tenantLimits()
  return {
    tenantId: id ?? 'default',
    isolated: id !== undefined,
    root: dataRoot(),
    dataDir: dataDir(),
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    usage: { sessions: tenantSessionCount(), storageBytes: tenantStorageBytes() },
  }
}

/** C-13：选择租户数据空间（写根级 tenant.json）。返回 restartRequired: true 由调用方/壳重启后端。 */
export function selectTenant(input: {
  id?: string
  limits?: { sessions?: number | null; storageBytes?: number | null }
}): { tenant: TenantInfo; restartRequired: true } {
  const current = readTenantConfig()
  let nextId = current.id
  if (input.id !== undefined) {
    const trimmed = input.id.trim()
    if (trimmed.length === 0 || trimmed === 'default') {
      nextId = undefined
    } else {
      if (!isValidTenantId(trimmed)) {
        throw new RpcFailure('bad-request', `非法租户 id：${input.id}（只允许字母 / 数字 / . _ -，最长 64，不能以点开头）`, {
          issues: ['tenant.id'],
        })
      }
      nextId = trimmed
    }
  }
  const limits: Record<string, number | undefined> = { ...(current.limits ?? {}) }
  if (input.limits !== undefined) {
    for (const key of ['sessions', 'storageBytes'] as const) {
      const value = input.limits[key]
      if (value === undefined) continue
      if (value === null || value === 0) delete limits[key]
      else if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new RpcFailure('bad-request', `非法配额 ${key}：${value}`, { issues: [`limits.${key}`] })
      } else limits[key] = Math.floor(value)
    }
  }
  const config: Parameters<typeof writeTenantConfig>[0] = {}
  if (nextId !== undefined) config.id = nextId
  const cleanLimits: TenantLimits = {}
  if (limits.sessions !== undefined) cleanLimits.sessions = limits.sessions
  if (limits.storageBytes !== undefined) cleanLimits.storageBytes = limits.storageBytes
  if (Object.keys(cleanLimits).length > 0) config.limits = cleanLimits
  writeTenantConfig(config)
  return { tenant: tenantInfo(), restartRequired: true }
}

/** 启动时校验：非法 id 直接失败，避免半启动后写到错误目录。 */
export function assertTenantId(): void {
  tenantId()
  ensureDataDir()
}
