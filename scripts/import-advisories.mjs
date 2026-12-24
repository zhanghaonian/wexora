/**
 * P3-5：注入 advisory 漏洞库。
 *
 * 漏洞库不联网抓取，由企业镜像 / CI 生成后显式注入，避免把「查询失败」
 * 伪装成「无漏洞」。写入 <dataDir>/advisories.json，供 SbomService 扫描使用。
 *
 * 用法：
 *   node scripts/import-advisories.mjs ./advisories.json
 *   node scripts/import-advisories.mjs --data-dir ./server/data ./advisories.json --strict
 *   node scripts/import-advisories.mjs ./advisories.json --json
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DIST = path.join(ROOT, 'server', 'dist')

export function parseArgs(argv) {
  const out = { strict: false, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') out.strict = true
    else if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--data-dir') out.dataDir = argv[++i]
    else if (arg.startsWith('-')) throw new Error('未知参数：' + arg)
    else if (out.file === undefined) out.file = arg
    else throw new Error('只能指定一个 advisory 文件：' + arg)
  }
  return out
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function rawRows(raw) {
  if (Array.isArray(raw)) return raw
  if (raw !== null && typeof raw === 'object' && Array.isArray(raw.advisories)) return raw.advisories
  return []
}

export async function importAdvisories(options = {}) {
  if (typeof options.file !== 'string' || options.file.length === 0) throw new Error('缺少 advisory 文件路径')
  const file = path.resolve(options.file)
  const dataDir = path.resolve(
    options.dataDir ??
      (process.env.WEXORA_SERVER_DATA !== undefined && process.env.WEXORA_SERVER_DATA.trim().length > 0
        ? process.env.WEXORA_SERVER_DATA
        : path.join(ROOT, 'server', 'data')),
  )
  if (!fs.existsSync(file)) throw new Error('未找到 advisory 文件：' + file)

  process.env.WEXORA_SERVER_DATA = dataDir
  const { parseAdvisories } = await import(pathToFileURL(path.join(DIST, 'services', 'sbom.js')).href)

  const raw = readJson(file)
  const rows = rawRows(raw)
  const parsed = parseAdvisories(raw)
  if (rows.length > 0 && parsed.length === 0) {
    throw new Error('advisory 文件没有可解析条目（每条至少需要 package 与 affectedRange）')
  }
  const invalid = rows.length - parsed.length
  if (options.strict === true && invalid > 0) {
    throw new Error('strict 模式：' + invalid + ' 条 advisory 缺少 package / affectedRange')
  }

  const target = path.join(dataDir, 'advisories.json')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify({ advisories: parsed }, null, 2), 'utf8')

  const stored = parseAdvisories(readJson(target))
  if (stored.length !== parsed.length) {
    throw new Error('写入校验失败：期望 ' + parsed.length + ' 条，实际 ' + stored.length + ' 条')
  }

  return {
    ok: true,
    file,
    dataDir,
    target,
    sourceRows: rows.length,
    advisories: stored.length,
    invalid,
  }
}

function printSummary(summary) {
  console.log('advisory 注入完成：' + summary.advisories + ' 条')
  console.log('  源文件  ' + summary.file)
  console.log('  目标    ' + summary.target)
  if (summary.invalid > 0) console.log('  跳过    ' + summary.invalid + ' 条缺少 package / affectedRange')
}

const invoked = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (invoked) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.help === true) {
      console.log('用法：node scripts/import-advisories.mjs <file> [--data-dir <dir>] [--strict] [--json]')
      process.exit(0)
    }
    const summary = await importAdvisories(args)
    if (args.json === true) console.log(JSON.stringify(summary, null, 2))
    else printSummary(summary)
    process.exit(summary.ok ? 0 : 1)
  } catch (error) {
    console.error('advisory 注入失败：' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}