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

export function dataDir(): string {
  const override = process.env.WEXORA_SERVER_DATA
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim())
  }
  const local = path.join(SERVER_ROOT, 'data')
  if (fs.existsSync(local)) return local
  return path.join(os.homedir(), '.wexora-server', 'data')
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
