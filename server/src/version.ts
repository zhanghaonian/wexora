/**
 * E-10：HOST_VERSION 单一来源——从根 `package.json` 读取版本号。
 *
 * 不用 `import ... with { type: 'json' }`：编译后文件在 `server/dist/version.js`，
 * 相对 JSON import 的路径与 esbuild 内存打包 / Node 版本（import attributes 需 20.10+）
 * 都会踩坑；直接 `readFileSync` 找根 `package.json` 在开发、esbuild 测试包与打包产物中一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function resolveRootVersion(): string {
  let here = path.resolve(process.cwd(), 'server', 'dist')
  try {
    here = path.dirname(fileURLToPath(import.meta.url))
  } catch {
    /* esbuild data: URL 内存打包下回退到 cwd 相对候选 */
  }
  const candidates = [
    path.resolve(here, '..', '..', 'package.json'),
    path.resolve(here, '..', 'package.json'),
    path.resolve(process.cwd(), 'package.json'),
    path.resolve(process.cwd(), '..', 'package.json'),
  ]
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string' && /^\d+\.\d+\.\d+/.test(parsed.version)) return parsed.version
    } catch {
      /* 尝试下一个候选路径 */
    }
  }
  throw new Error(`无法从根 package.json 解析 HOST_VERSION（尝试路径：${candidates.join(', ')}）`)
}

export const HOST_VERSION: string = resolveRootVersion()
