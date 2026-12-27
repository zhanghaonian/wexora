/**
 * P3-5：发布门禁。
 *
 * 读取本地运营证据（preset-governance.json / sbom/*.json），
 * 在发布前阻断：
 *   - 最近一次 live eval 未通过；
 *   - SBOM 命中 critical / high advisory。
 *
 * 非 strict 模式允许「证据缺失」仅告警，方便本地首次接入；CI / 发布流程应使用
 * `--strict`，此时任何缺失证据或低危告警都会失败。
 *
 * 用法：
 *   node scripts/release-gate.mjs --strict
 *   node scripts/release-gate.mjs --data-dir ./server/data --json
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const DIST = path.join(ROOT, 'server', 'dist')

export function parseArgs(argv) {
  const out = { strict: false, json: false, allowMissingEval: false, allowLowAdvisories: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--strict') out.strict = true
    else if (arg === '--json') out.json = true
    else if (arg === '--allow-missing-eval') out.allowMissingEval = true
    else if (arg === '--allow-low-advisories') out.allowLowAdvisories = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--data-dir') out.dataDir = argv[++i]
    else if (arg === '--eval') out.evalFile = argv[++i]
    else if (arg === '--sbom-dir') out.sbomDir = argv[++i]
    else if (arg === '--advisories') out.advisoriesFile = argv[++i]
    else throw new Error(`未知参数：${arg}`)
  }
  return out
}

function defaultDataDir() {
  const override = process.env.WEXORA_SERVER_DATA
  return path.resolve(override && override.trim().length > 0 ? override : path.join(ROOT, 'server', 'data'))
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function latestLiveRuns(runs) {
  const latest = new Map()
  for (const run of runs) {
    if (run?.mode !== 'live' || typeof run.presetId !== 'string') continue
    const previous = latest.get(run.presetId)
    if (previous === undefined || (Number(run.at) || 0) >= (Number(previous.at) || 0)) latest.set(run.presetId, run)
  }
  return latest
}

export async function runReleaseGate(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? defaultDataDir())
  const evalFile = path.resolve(options.evalFile ?? path.join(dataDir, 'preset-governance.json'))
  const sbomDir = path.resolve(options.sbomDir ?? path.join(dataDir, 'sbom'))
  const advisoriesFile = path.resolve(options.advisoriesFile ?? path.join(dataDir, 'advisories.json'))
  const strict = options.strict === true
  const allowMissingEval = options.allowMissingEval === true
  const allowLowAdvisories = options.allowLowAdvisories === true
  const checks = []
  const warnings = []
  const errors = []

  const pass = (name, detail = '') => checks.push({ name, ok: true, detail })
  const fail = (name, detail = '') => errors.push({ name, ok: false, detail })
  // 仅对一次性豁免场景：缺少 live eval 证据降级为「不阻断」的告警。
  const warnAllowed = (name, detail = '') => warnings.push({ name: `${name}:allowed`, ok: false, allowed: true, detail })
  const warn = (name, detail = '') => warnings.push({ name, ok: false, detail })

  const { parseAdvisories, scanAdvisories, supplyChainStatus } = await import(
    pathToFileURL(path.join(DIST, 'services', 'sbom.js')).href
  )

  // ------------------------------------------------------------- eval gate
  if (!fs.existsSync(evalFile)) {
    if (allowMissingEval) warnAllowed('eval:evidence-missing', `未找到 ${path.relative(ROOT, evalFile)}`)
    else warn('eval:evidence-missing', `未找到 ${path.relative(ROOT, evalFile)}`)
  } else {
    let state
    try {
      state = readJson(evalFile)
    } catch (error) {
      fail('eval:invalid-json', error instanceof Error ? error.message : String(error))
      state = undefined
    }
    const runs = Array.isArray(state?.runs) ? state.runs : []
    const latest = latestLiveRuns(runs)
    if (latest.size === 0) {
      if (allowMissingEval) warnAllowed('eval:no-live-run', '没有 live eval 记录')
      else warn('eval:no-live-run', '没有 live eval 记录，无法证明预设发布门禁已执行')
    }
    for (const [presetId, run] of latest) {
      if (run.ok === true && run.total > 0) {
        pass('eval:pass', `${presetId} passRate=${Math.round((Number(run.passRate) || 0) * 1000) / 10}%`)
      } else {
        fail('eval:fail', `${presetId}：${run.reason ?? `passRate=${run.passRate ?? 0}`}`)
      }
    }
  }

  // --------------------------------------------------------------- sbom gate
  let advisories = []
  if (!fs.existsSync(advisoriesFile)) {
    warn('sbom:advisories-missing', `未找到 ${path.relative(ROOT, advisoriesFile)}，扫描结果不能视为「无漏洞」`)
  } else {
    try {
      const feed = readJson(advisoriesFile)
      advisories = parseAdvisories(feed)
      // 「扫过了、0 条」是证据，「库是空的」不是：靠采集脚本（scripts/prepare-release-evidence.mjs）
      // 写进文件的 scan 块区分，避免空文件被当成「无漏洞」通过。
      const scanned = feed !== null && typeof feed === 'object' && feed.scan !== undefined
      if (advisories.length === 0 && scanned === false) {
        warn('sbom:advisories-empty', 'advisory 库为空，且没有 scan 记录可以证明扫描范围')
      } else {
        pass('sbom:advisories-loaded', `${advisories.length} 条 advisory`)
      }
    } catch (error) {
      fail('sbom:advisories-invalid', error instanceof Error ? error.message : String(error))
    }
  }

  if (!fs.existsSync(sbomDir)) {
    warn('sbom:evidence-missing', `未找到 ${path.relative(ROOT, sbomDir)}`)
  } else {
    const files = fs.readdirSync(sbomDir).filter((name) => name.endsWith('.json'))
    if (files.length === 0) {
      warn('sbom:no-sbom', '没有 SBOM 文件')
    }
    for (const name of files) {
      const file = path.join(sbomDir, name)
      let sbom
      try {
        sbom = readJson(file)
      } catch (error) {
        fail('sbom:invalid-json', `${name}：${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const findings = scanAdvisories(sbom, advisories)
      const status = supplyChainStatus(findings)
      if (status === 'critical' || status === 'high') {
        fail('sbom:advisory', `${name} status=${status} findings=${findings.map((item) => item.advisoryId).join(',')}`)
      } else if (status === 'low') {
        const detail = `${name} 命中低危 advisory ${findings.map((item) => item.advisoryId).join(',')}`
        if (allowLowAdvisories) warnAllowed('sbom:low', `${detail}`)
        else warn('sbom:low', detail)
      } else {
        pass('sbom:clean', `${name} packages=${Array.isArray(sbom.packages) ? sbom.packages.length : 0}`)
      }
    }
  }

  const blockingWarnings = warnings.filter((item) => item.allowed !== true)
  const ok = errors.length === 0 && (!strict || blockingWarnings.length === 0)
  const summary = {
    ok,
    strict,
    allowMissingEval,
    allowLowAdvisories,
    dataDir,
    evalFile,
    sbomDir,
    advisoriesFile,
    checks,
    warnings,
    errors,
  }
  return summary
}

function printSummary(summary) {
  console.log(`发布门禁：${summary.ok ? '通过' : '失败'}${summary.strict ? '（strict）' : ''}`)
  for (const item of summary.checks) console.log(`  ✓ ${item.name}  ${item.detail}`)
  for (const item of summary.warnings) console.log(`  ! ${item.name}  ${item.detail}${item.allowed === true ? '（已豁免）' : ''}`)
  for (const item of summary.errors) console.log(`  ✗ ${item.name}  ${item.detail}`)
}

const invoked = process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (invoked) {
  try {
    const args = parseArgs(process.argv.slice(2))
    if (args.help === true) {
      console.log('用法：node scripts/release-gate.mjs [--strict] [--json] [--data-dir <dir>] [--eval <file>] [--allow-missing-eval] [--allow-low-advisories] [--health <file>] [--sbom-dir <dir>] [--advisories <file>]')
      process.exit(0)
    }
    const summary = await runReleaseGate(args)
    if (args.json === true) console.log(JSON.stringify(summary, null, 2))
    else printSummary(summary)
    process.exit(summary.ok ? 0 : 1)
  } catch (error) {
    console.error(`发布门禁执行失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}