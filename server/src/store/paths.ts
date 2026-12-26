/**
 * 数据目录解析。
 *
 * 优先级：
 *   1. WEXORA_SERVER_DATA 环境变量（绝对/相对路径）
 *   2. 与本服务同级的 data/（开发态 server/../data）
 *   3. 用户目录 ~/.wexora-server/data（打包态兜底）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** server/dist/store -> server/（编译后上跳两层）。 */
const SERVER_ROOT = path.resolve(HERE, '..', '..')

/**
 * P5-7：租户 id。
 *
 * 单进程只服务一个租户：`WEXORA_TENANT_ID` 决定数据根目录下的
 * `tenants/<id>/` 命名空间。同一台机器跑多个进程（每租户一个）即可做到
 * 会话 / 预设 / 插件 / 审计 / SBOM / advisory 全量隔离；共享进程内的
 * 行级租户隔离仍未实现（如实标注）。
 */
export const TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function isValidTenantId(id: string): boolean {
  return TENANT_ID_RE.test(id) && id !== '.' && id !== '..'
}

export interface RootTenantConfig {
  id?: string
  limits?: { sessions?: number; storageBytes?: number }
}

/** C-13：根级租户配置文件（位于 <dataRoot>/tenant.json，不属于任何租户目录）。 */
export function tenantConfigFile(): string {
  return path.join(dataRoot(), 'tenant.json')
}

export function readTenantConfig(): RootTenantConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(tenantConfigFile(), 'utf8')) as RootTenantConfig
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function writeTenantConfig(config: RootTenantConfig): void {
  fs.mkdirSync(dataRoot(), { recursive: true })
  const tmp = tenantConfigFile() + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, tenantConfigFile())
}

export function tenantId(): string | undefined {
  const rawEnv = process.env.WEXORA_TENANT_ID
  const raw = rawEnv !== undefined && rawEnv.trim().length > 0 ? rawEnv.trim() : readTenantConfig().id
  if (raw === undefined) return undefined
  const id = String(raw).trim()
  if (id.length === 0) return undefined
  if (!isValidTenantId(id)) {
    throw new Error(`非法租户 ID：${raw}（只允许字母 / 数字 / . _ -，最长 64）`)
  }
  return id
}

/** 数据根目录（不含租户后缀）。 */
export function dataRoot(): string {
  const override = process.env.WEXORA_SERVER_DATA
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim())
  }
  const local = path.join(SERVER_ROOT, 'data')
  if (fs.existsSync(local)) return local
  return path.join(os.homedir(), '.wexora-server', 'data')
}

export function dataDir(): string {
  const root = dataRoot()
  const tenant = tenantId()
  return tenant === undefined ? root : path.join(root, 'tenants', tenant)
}

export function ensureDataDir(): string {
  const dir = dataDir()
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 数据文件的完整路径。 */
export function dataFile(name: string): string {
  return path.join(ensureDataDir(), name)
}
