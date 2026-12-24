/**
 * P5-8：把平台沙箱二进制随包分发。
 *
 * 开发机上 bwrap / sandbox-exec 通常来自系统包管理器（/usr/bin、/usr/local/bin），
 * 打包后用户机器上不一定存在。这里在打包前把当前平台的二进制复制到
 * `dist/sandbox/<platform>-<arch>/`，并生成带 SHA256 的 manifest，运行时由
 * `server/src/sandbox/osIsolation.ts` 校验后使用。
 *
 * 用法：
 *   node scripts/collect-sandbox-binaries.mjs                 # 当前平台
 *   node scripts/collect-sandbox-binaries.mjs --optional      # 找不到不报错
 *   node scripts/collect-sandbox-binaries.mjs --out dist/sandbox
 *   WEXORA_BWRAP_PATH=/nix/store/.../bwrap node scripts/collect-sandbox-binaries.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

const PLATFORM_BINARIES = {
  linux: ['bwrap'],
  darwin: ['sandbox-exec'],
  win32: [],
}

export function sha256File(file) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(file))
  return hash.digest('hex')
}

/** 在 PATH 里找可执行文件（Windows 下尝试 PATHEXT）。 */
export function findOnPath(name, { platform = process.platform, env = process.env } = {}) {
  const exts = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter((item) => item.length > 0)
    : ['']
  const dirs = (env.PATH ?? '').split(path.delimiter).filter((item) => item.length > 0)
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`)
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        /* 继续找 */
      }
    }
  }
  return undefined
}

function envSourceName(name) {
  return `WEXORA_${name.replace(/-/g, '_').toUpperCase()}_PATH`
}

function readManifest(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return raw !== null && typeof raw === 'object' && Array.isArray(raw.entries) ? raw : { version: 1, entries: [] }
  } catch {
    return { version: 1, entries: [] }
  }
}

function atomicWriteJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/**
 * 收集并写入分发产物。
 *
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {string} [options.arch]
 * @param {string} [options.outDir]
 * @param {boolean} [options.optional] 找不到二进制时不抛错，manifest 记 missing。
 * @param {Record<string, string>} [options.sources] 名称 -> 绝对路径（测试注入）
 * @param {(name: string) => string | undefined} [options.resolveBinary]
 * @returns {{ platform: string, arch: string, outDir: string, entries: Array<object>, missing: string[] }}
 */
export function collectSandboxBinaries(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const outDir = path.resolve(options.outDir ?? path.join(ROOT, 'dist', 'sandbox'))
  const names = PLATFORM_BINARIES[platform] ?? []
  const manifestFile = path.join(outDir, 'manifest.json')
  const manifest = readManifest(manifestFile)
  const dirName = `${platform}-${arch}`
  const entries = []
  const missing = []

  for (const name of names) {
    const source = options.sources?.[name]
      ?? (options.resolveBinary?.(name))
      ?? (process.env[envSourceName(name)] || undefined)
      ?? findOnPath(name, { platform })
    if (source === undefined || !fs.existsSync(source)) {
      missing.push(name)
      if (options.optional !== true) {
        throw new Error(`找不到 ${name}（${platform}/${arch}）。可用 WEXORA_${name.toUpperCase()}_PATH 指定路径。`)
      }
      continue
    }
    const target = path.join(outDir, dirName, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(source, target)
    // Linux / macOS 上必须是可执行文件；复制会丢 mode，显式补回来。
    if (platform !== 'win32') fs.chmodSync(target, 0o755)
    const entry = {
      platform,
      arch,
      name,
      relativePath: path.posix.join(dirName, name),
      size: fs.statSync(target).size,
      sha256: sha256File(target),
      source: path.resolve(source),
    }
    entries.push(entry)
    const index = manifest.entries.findIndex(
      (item) => item.platform === platform && item.arch === arch && item.name === name,
    )
    if (index >= 0) manifest.entries[index] = entry
    else manifest.entries.push(entry)
  }

  manifest.version = 1
  manifest.generatedAt = new Date().toISOString()
  manifest.platform = platform
  manifest.arch = arch
  atomicWriteJson(manifestFile, manifest)

  return { platform, arch, outDir, entries, missing, manifestFile }
}

/**
 * 校验分发目录：manifest 里的每一项都要存在且 SHA256 一致。
 * 返回 `{ ok, checked, problems }`。
 */
export function verifySandboxBundle(outDir = path.join(ROOT, 'dist', 'sandbox'), { platform = process.platform, arch = process.arch } = {}) {
  const manifestFile = path.join(outDir, 'manifest.json')
  const problems = []
  if (!fs.existsSync(manifestFile)) {
    return { ok: false, checked: 0, problems: [`缺少 manifest：${manifestFile}`] }
  }
  const manifest = readManifest(manifestFile)
  const rows = manifest.entries.filter((item) => item.platform === platform && item.arch === arch)
  for (const row of rows) {
    const file = path.join(outDir, row.relativePath)
    if (!fs.existsSync(file)) {
      problems.push(`缺少 ${row.relativePath}`)
      continue
    }
    const actual = sha256File(file)
    if (actual !== row.sha256) problems.push(`SHA256 不匹配 ${row.relativePath}`)
  }
  return { ok: problems.length === 0, checked: rows.length, problems }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  const options = { optional: argv.includes('--optional') }
  const outIndex = argv.indexOf('--out')
  if (outIndex >= 0) options.outDir = argv[outIndex + 1]
  const platformIndex = argv.indexOf('--platform')
  if (platformIndex >= 0) options.platform = argv[platformIndex + 1]
  const archIndex = argv.indexOf('--arch')
  if (archIndex >= 0) options.arch = argv[archIndex + 1]
  const result = collectSandboxBinaries(options)
  console.log(
    `[sandbox] ${result.platform}/${result.arch}: ${result.entries.length} 个二进制，` +
      `${result.missing.length} 个缺失 -> ${result.outDir}`,
  )
  for (const entry of result.entries) console.log(`  ✓ ${entry.relativePath} sha256=${entry.sha256.slice(0, 12)}…`)
  for (const name of result.missing) console.log(`  ! 缺少 ${name}`)
  if (result.missing.length > 0 && options.optional !== true) process.exit(1)
}
