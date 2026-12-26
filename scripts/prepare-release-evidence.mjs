/**
 * 生成发布门禁（`scripts/release-gate.mjs --strict`）需要的运营证据。
 *
 * 门禁本身只读证据、不采集证据，所以「接进发布链」要两半都齐：
 *   1. 本脚本：在 runner 上采集**真实**证据（SBOM + advisory 库），采不到就 exit 2；
 *   2. release-gate.mjs：证据缺失 / 命中 high、critical 就 exit 1。
 *
 * 采集口径（都是本地事实，不猜）：
 *   - SBOM：`server/dist/services/sbom.js` 的 `generateSbom()` 读根 `package.json` 的
 *     dependencies / optionalDependencies 实际安装版本，再并入 `package-lock.json`
 *     里 `dev !== true` 的全部条目（传递依赖）。产物 `<dataDir>/sbom/wexora.json`。
 *   - advisory 库：`npm audit --json` 的 `vulnerabilities[].via[]` 里**对象形态**的条目
 *     （带 title / url 的那些才是真正的 advisory；字符串形态只是「经由某个传递依赖」）。
 *     产物 `<dataDir>/advisories.json`，并附 `scan` 块记录本次扫描范围——门禁据此区分
 *     「扫过了、0 条」与「advisory 库是空的、等于没证据」。
 *
 * 不采集的东西：`preset-governance.json`（live eval 证据）只能由真实跑过一次 live eval
 * 的后端写出（`server/src/services/presetGovernance.ts`）。这里**故意不伪造**：
 * 没有它时 `--strict` 直接失败，这正是「没证据 ≠ 通过」。
 *
 * 用法：
 *   node scripts/prepare-release-evidence.mjs
 *   node scripts/prepare-release-evidence.mjs --data-dir ./server/data --skip-advisories
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { npmAuditJson } from './lib/npm-audit.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DIST = path.join(ROOT, 'server', 'dist')

function parseArgs(argv) {
  const out = { dataDir: undefined, skipSbom: false, skipAdvisories: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--data-dir') out.dataDir = argv[++i]
    else if (arg === '--skip-sbom') out.skipSbom = true
    else if (arg === '--skip-advisories') out.skipAdvisories = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return out
}

function fail(message) {
  console.error(`[release-evidence] ${message}`)
  process.exit(2)
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function npmBin() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm'
}

/** 从 package-lock.json 取生产依赖全集（dev !== true）。 */
function lockPackages() {
  const lockFile = path.join(ROOT, 'package-lock.json')
  if (!fs.existsSync(lockFile)) return []
  const lock = readJson(lockFile)
  const rows = []
  for (const [key, value] of Object.entries(lock?.packages ?? {})) {
    if (key.length === 0) continue
    if (value?.dev === true) continue
    const version = typeof value?.version === 'string' ? value.version : undefined
    if (version === undefined) continue
    const at = key.lastIndexOf('node_modules/')
    const name = at >= 0 ? key.slice(at + 'node_modules/'.length) : key
    if (name.length === 0 || name.includes('/node_modules/')) continue
    rows.push({
      name,
      version,
      ...(typeof value.integrity === 'string' ? { integrity: value.integrity } : {}),
      ...(typeof value.resolved === 'string' ? { resolved: value.resolved } : {}),
      ...(typeof value.license === 'string' ? { license: value.license } : {}),
    })
  }
  return rows
}

async function buildSbom(meta) {
  const sbomModule = path.join(DIST, 'services', 'sbom.js')
  if (!fs.existsSync(sbomModule)) {
    fail(`缺少 ${path.relative(ROOT, sbomModule)}；请先 npm run build:server`)
  }
  const { generateSbom } = await import(pathToFileURL(sbomModule).href)
  const sbom = generateSbom(ROOT, meta)
  const merged = new Map(sbom.packages.map((pkg) => [`${pkg.name}@${pkg.version}`, pkg]))
  for (const pkg of lockPackages()) {
    const key = `${pkg.name}@${pkg.version}`
    if (!merged.has(key)) merged.set(key, pkg)
  }
  sbom.packages = [...merged.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  )
  sbom.plugin = { id: 'wexora', version: meta.version }
  sbom.SPDXID = 'SPDXRef-wexora-release'
  return sbom
}

/** `npm audit --json --omit=dev` → advisory 库条目（口径 = 真正会打进安装包的依赖）。 */
function auditAdvisories() {
  const audit = npmAuditJson(['audit', '--json', '--omit=dev'], { cwd: ROOT })
  const raw = audit.raw
  if (raw.length === 0) {
    fail(`npm audit 没有输出（网络 / registry 不可用？）——「审计不了」不等于「没有漏洞」\n${audit.stderr.slice(0, 600)}`)
  }
  let report
  try {
    report = JSON.parse(raw)
  } catch (error) {
    fail(`npm audit 输出不是 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (report?.error !== undefined) {
    fail(`npm audit 报错：${JSON.stringify(report.error).slice(0, 600)}`)
  }

  const vulnerabilities = report?.vulnerabilities ?? {}
  const advisories = new Map()
  for (const [installed, item] of Object.entries(vulnerabilities)) {
    const via = Array.isArray(item?.via) ? item.via : []
    const objects = via.filter((entry) => entry !== null && typeof entry === 'object')
    // 没有对象形态的 via 时退化成一个「该包自身被标记」的条目，保证不丢信号。
    if (objects.length === 0) {
      advisories.set(`${installed}@${item?.range ?? '*'}:npm`, {
        id: `npm:${installed}@${item?.range ?? '*'}`,
        package: installed,
        affectedRange: String(item?.range ?? '*'),
        severity: String(item?.severity ?? 'moderate'),
        summary: String(item?.via?.filter((entry) => typeof entry === 'string').join(', ') || installed),
      })
      continue
    }
    for (const entry of objects) {
      const id = String(entry.url ?? entry.title ?? `${installed}:${entry.title}`)
      if (advisories.has(id)) continue
      advisories.set(id, {
        id,
        package: String(entry.name ?? installed),
        affectedRange: String(entry.range ?? item?.range ?? '*'),
        severity: String(entry.severity ?? item?.severity ?? 'moderate'),
        summary: String(entry.title ?? id),
        ...(entry.cvss?.score !== undefined ? { cvss: entry.cvss.score } : {}),
      })
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    source: 'npm-audit',
    scan: {
      packages: Object.keys(vulnerabilities).length,
      vulnerabilities: report?.metadata?.vulnerabilities ?? {},
      command: 'npm audit --json --omit=dev',
    },
    advisories: [...advisories.values()],
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help === true) {
    console.log('用法：node scripts/prepare-release-evidence.mjs [--data-dir <dir>] [--skip-sbom] [--skip-advisories]')
    return
  }
  const dataDir = path.resolve(args.dataDir ?? process.env.WEXORA_SERVER_DATA ?? path.join(ROOT, 'server', 'data'))
  const rootPkg = readJson(path.join(ROOT, 'package.json'))
  const meta = { id: 'wexora', version: typeof rootPkg.version === 'string' ? rootPkg.version : '0.0.0' }

  fs.mkdirSync(dataDir, { recursive: true })
  console.log(`[release-evidence] 数据目录：${path.relative(ROOT, dataDir) || dataDir}`)

  if (args.skipSbom !== true) {
    const sbom = await buildSbom(meta)
    const sbomDir = path.join(dataDir, 'sbom')
    fs.mkdirSync(sbomDir, { recursive: true })
    const file = path.join(sbomDir, 'wexora.json')
    fs.writeFileSync(file, JSON.stringify(sbom, null, 2), 'utf8')
    console.log(`[release-evidence] SBOM：${path.relative(ROOT, file)}（${sbom.packages.length} 个包）`)
  }

  if (args.skipAdvisories !== true) {
    const feed = auditAdvisories()
    const file = path.join(dataDir, 'advisories.json')
    fs.writeFileSync(file, JSON.stringify(feed, null, 2), 'utf8')
    const counts = feed.advisories.reduce((acc, item) => {
      acc[item.severity] = (acc[item.severity] ?? 0) + 1
      return acc
    }, {})
    console.log(
      `[release-evidence] advisory 库：${path.relative(ROOT, file)}（${feed.advisories.length} 条 ${JSON.stringify(counts)}）`,
    )
  }

  const evalFile = path.join(dataDir, 'preset-governance.json')
  if (!fs.existsSync(evalFile)) {
    console.log(
      `[release-evidence] 提示：未找到 ${path.relative(ROOT, evalFile)}（live eval 证据）。`
        + '本脚本不伪造该证据；release-gate --strict 会因此失败，除非先在真实环境跑过一次 live eval。',
    )
  }
}

await main()