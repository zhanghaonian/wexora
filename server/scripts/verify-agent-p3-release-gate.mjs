/**
 * P3-5 回归：发布门禁。
 *
 * 断言 eval / SBOM advisory 两类证据都能阻断发布，strict 模式下警告同样失败，
 * 非 strict 模式只告警。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p3-release-gate.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p3-gate-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const { runReleaseGate } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'release-gate.mjs')).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  -- ${detail}` : ''}`)
}

const now = Date.now()

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}

function makeCase(name, options = {}) {
  const dir = path.join(tmp, name)
  const dataDir = path.join(dir, 'data')
  const evalFile = path.join(dataDir, 'preset-governance.json')
  const sbomDir = path.join(dataDir, 'sbom')
  const advisoriesFile = path.join(dataDir, 'advisories.json')
  fs.mkdirSync(dataDir, { recursive: true })

  if (options.eval !== false) {
    writeJson(evalFile, {
      runs: [{
        id: 'eval-1',
        presetId: 'p1',
        mode: 'live',
        at: now,
        ok: options.evalOk !== false,
        ...(options.evalOk === false ? { reason: 'passRate 0.2 < 0.8' } : {}),
        results: [],
        passed: options.evalOk === false ? 0 : 2,
        total: 2,
        passRate: options.evalOk === false ? 0.2 : 1,
        avgLatencyMs: 10,
        totalCostUsd: 0.01,
        toolDenialRate: 0,
      }],
    })
  }
  if (options.sbom !== false) {
    writeJson(path.join(sbomDir, 'p1.json'), {
      spdxVersion: 'SPDX-2.3',
      SPDXID: 'SPDXRef-p1',
      name: 'p1',
      version: '1.0.0',
      generatedAt: new Date(now).toISOString(),
      plugin: { id: 'p1', version: '1.0.0' },
      packages: [{ name: 'lodash', version: '4.17.20' }],
      source: 'wexora-sbom',
    })
  }
  if (options.advisories !== false) {
    writeJson(advisoriesFile, {
      advisories: options.advisoryCritical === true
        ? [{ id: 'ADV-001', package: 'lodash', affectedRange: '<4.17.21', severity: 'critical', summary: 'prototype pollution', fix: '4.17.21' }]
        : [{ id: 'ADV-002', package: 'other-pkg', affectedRange: '<1.0.0', severity: 'low', summary: 'not used' }],
    })
  }
  return { dataDir, evalFile, sbomDir, advisoriesFile }
}

const names = (rows) => rows.map((item) => item.name)

// ------------------------------------------------------------- 全部通过
const good = makeCase('good')
const goodSummary = await runReleaseGate({ ...good, strict: true })
check('全部证据通过', goodSummary.ok === true, JSON.stringify({ errors: names(goodSummary.errors), warnings: names(goodSummary.warnings) }))
check('eval 通过被记录', names(goodSummary.checks).includes('eval:pass'))
check('sbom clean 被记录', names(goodSummary.checks).includes('sbom:clean'))

// ------------------------------------------------------------- eval 失败
const badEval = makeCase('bad-eval', { evalOk: false })
const badEvalSummary = await runReleaseGate(badEval)
check('eval 失败阻断发布', badEvalSummary.ok === false && names(badEvalSummary.errors).includes('eval:fail'))

// ------------------------------------------------------------- critical advisory
const badSbom = makeCase('bad-sbom', { advisoryCritical: true })
const badSbomSummary = await runReleaseGate(badSbom)
check('critical advisory 阻断发布', badSbomSummary.ok === false && names(badSbomSummary.errors).includes('sbom:advisory'))

// ------------------------------------------------------------- strict 警告
const missing = makeCase('missing', { advisories: false, sbom: false })
const missingStrict = await runReleaseGate({ ...missing, strict: true })
const missingLoose = await runReleaseGate(missing)
check('strict 下警告也失败', missingStrict.ok === false && missingStrict.warnings.length > 0)
check('非 strict 下警告不阻断', missingLoose.ok === true && missingLoose.warnings.length > 0)

// ------------------------------------------------------------- 无证据
const emptyDir = path.join(tmp, 'empty')
fs.mkdirSync(emptyDir, { recursive: true })
const emptySummary = await runReleaseGate({ dataDir: emptyDir })
check('无证据时仅告警', emptySummary.ok === true && emptySummary.errors.length === 0 && emptySummary.warnings.length > 0)

// ------------------------------------------------------------- E-1：high advisory + 真实 CLI 退出码
import { spawnSync } from 'node:child_process'

const badHigh = makeCase('bad-high')
writeJson(path.join(badHigh.sbomDir, 'p1.json'), {
  spdxVersion: 'SPDX-2.3',
  SPDXID: 'SPDXRef-p1',
  name: 'p1',
  version: '1.0.0',
  generatedAt: new Date(now).toISOString(),
  plugin: { id: 'p1', version: '1.0.0' },
  packages: [{ name: 'lodash', version: '4.17.20' }],
  source: 'wexora-sbom',
})
writeJson(badHigh.advisoriesFile, {
  scan: { command: 'fixture', packages: 1 },
  advisories: [{ id: 'ADV-HIGH', package: 'lodash', affectedRange: '<4.17.21', severity: 'high', summary: 'high fixture' }],
})
const badHighSummary = await runReleaseGate({ ...badHigh, strict: true })
check('high advisory 阻断发布（strict）', badHighSummary.ok === false && names(badHighSummary.errors).includes('sbom:advisory'))

function cliExit(fixture) {
  const r = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'release-gate.mjs'),
    '--strict',
    '--data-dir', fixture.dataDir,
    '--sbom-dir', fixture.sbomDir,
    '--advisories', fixture.advisoriesFile,
    '--eval', fixture.evalFile,
  ], { encoding: 'utf8' })
  return r.status
}
check('CLI --strict 命中 high advisory 进程退出码为 1', cliExit(badHigh) === 1)
check('CLI --strict eval 未通过进程退出码为 1', cliExit(badEval) === 1)
check('CLI --strict 全部证据合规进程退出码为 0', cliExit(good) === 0)

console.log(`\n${results.filter((item) => item.ok).length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(results.every((item) => item.ok) ? 0 : 1)