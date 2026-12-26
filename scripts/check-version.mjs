#!/usr/bin/env node
/**
 * E-10：版本号一致性门禁。
 *
 * 校验：
 *  1. 根 package.json.version === server/package.json.version === package-lock.json 根版本；
 *  2. HOST_VERSION 从 `server/src/version.ts` 读取根 package.json，`methods.ts` 不再硬编码版本字面量；
 *  3. CHANGELOG.md 含当前版本的非空段落（release.yml 直接提取为发行说明）；
 *  4. 若已编译 `server/dist/version.js`，运行期读取的 HOST_VERSION 必须与根版本一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export async function collectVersionIssues(rootDir = ROOT_DEFAULT) {
  const issues = []
  const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  const version = String(rootPkg.version)
  const serverPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'server', 'package.json'), 'utf8'))
  if (serverPkg.version !== version) {
    issues.push(`server/package.json version=${serverPkg.version} 与根 package.json ${version} 不一致`)
  }
  const lockFile = path.join(rootDir, 'package-lock.json')
  if (fs.existsSync(lockFile)) {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    if (lock.version !== version || lock.packages?.['']?.version !== version) {
      issues.push(`package-lock.json 根版本（${lock.version} / ${lock.packages?.['']?.version}）与 package.json ${version} 不一致`)
    }
  }

  const methodsSrc = fs.readFileSync(path.join(rootDir, 'server', 'src', 'methods.ts'), 'utf8')
  const hardcodedInMethods = methodsSrc.match(/HOST_VERSION\s*=\s*['"]([^'"]+)['"]/)
  if (hardcodedInMethods !== null) {
    issues.push(`methods.ts 硬编码了 HOST_VERSION = '${hardcodedInMethods[1]}'（应统一从 ./version.js 引入）`)
  }
  if (!methodsSrc.includes('./version.js')) {
    issues.push('methods.ts 未从 ./version.js 引入 HOST_VERSION')
  }
  const versionSrc = fs.readFileSync(path.join(rootDir, 'server', 'src', 'version.ts'), 'utf8')
  if (!versionSrc.includes('package.json') || !versionSrc.includes('readFileSync')) {
    issues.push('version.ts 未从根 package.json 动态读取版本')
  }

  // 发行说明门禁：CHANGELOG 必须有当前版本的非空段落，避免 release.yml 静默退回 commit 列表。
  const changelogPath = path.join(rootDir, 'CHANGELOG.md')
  if (!fs.existsSync(changelogPath)) {
    issues.push('缺少 CHANGELOG.md（release.yml 需要当前版本段落作为发行说明）')
  } else {
    const raw = fs.readFileSync(changelogPath, 'utf8').replace(/\r\n?/g, '\n')
    const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // 注意结尾锚点用 (?![\s\S]) 而不是 $：多行模式下 $ 会匹配第一行末尾，导致抓出空段落。
    const re = new RegExp(`^## \\[${escaped}\\][^\\n]*\\n([\\s\\S]*?)(?=^## \\[|(?![\\s\\S]))`, 'm')
    const match = re.exec(raw)
    const section = match ? match[1].trim() : ''
    if (section.length < 20) {
      issues.push(`CHANGELOG.md 缺少当前版本 [${version}] 的非空段落（请先填写发行说明再发版）`)
    }
  }

  const distVersion = path.join(rootDir, 'server', 'dist', 'version.js')
  if (fs.existsSync(distVersion)) {
    try {
      const mod = await import(`${pathToFileURL(distVersion).href}?t=${Date.now()}`)
      if (mod.HOST_VERSION !== version) {
        issues.push(`运行期 HOST_VERSION=${mod.HOST_VERSION} 与根 package.json ${version} 不一致`)
      }
    } catch (error) {
      issues.push(`加载 dist/version.js 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return issues
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const issues = await collectVersionIssues()
  if (issues.length > 0) {
    console.error('✗ 版本一致性检查失败：')
    for (const item of issues) console.error(`  - ${item}`)
    process.exit(1)
  }
  const version = JSON.parse(fs.readFileSync(path.join(ROOT_DEFAULT, 'package.json'), 'utf8')).version
  console.log(`✓ 版本号一致：package.json / server/package.json / HOST_VERSION = ${version}`)
}
