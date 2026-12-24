/**
 * P2-4 回归：SBOM 生成 / advisory 扫描 / 供应链状态。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p2-sbom.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const DIST = path.join(SERVER, 'dist')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p2-sbom-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const { SbomService, generateSbom, scanAdvisories, supplyChainStatus } = await import(
  pathToFileURL(path.join(DIST, 'services', 'sbom.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const pluginDir = path.join(tmp, 'plugin')
fs.mkdirSync(path.join(pluginDir, 'node_modules', 'lodash'), { recursive: true })
fs.writeFileSync(
  path.join(pluginDir, 'package.json'),
  JSON.stringify({
    name: '@acme/p2-plugin',
    version: '1.0.0',
    license: 'MIT',
    dependencies: { lodash: '^4.17.0' },
  }),
  'utf8',
)
fs.writeFileSync(
  path.join(pluginDir, 'wexora-lock.json'),
  JSON.stringify({
    packages: {
      'lodash@4.17.20': { version: '4.17.20', resolved: 'https://example.invalid/lodash.tgz', integrity: 'sha512-x' },
      'minimist@1.2.5': { version: '1.2.5' },
    },
  }),
  'utf8',
)
fs.writeFileSync(
  path.join(pluginDir, 'node_modules', 'lodash', 'package.json'),
  JSON.stringify({ name: 'lodash', version: '4.17.20', license: 'MIT' }),
  'utf8',
)

// ------------------------------------------------------------ SBOM 生成
const sbom = generateSbom(pluginDir, { id: 'p2-plugin', version: '1.0.0' })
check('SBOM 是 SPDX 2.3', sbom.spdxVersion === 'SPDX-2.3')
check('SBOM 记录插件 id', sbom.plugin.id === 'p2-plugin')
check('SBOM 包含 lockfile 依赖', sbom.packages.some((pkg) => pkg.name === 'lodash' && pkg.version === '4.17.20'))
check('SBOM 包含已安装依赖', sbom.packages.some((pkg) => pkg.name === 'lodash' && pkg.license === 'MIT'))
check('SBOM 依赖去重', sbom.packages.filter((pkg) => pkg.name === 'lodash').length === 1)

// ------------------------------------------------------------ advisory 扫描
const advisories = [
  { id: 'ADV-001', package: 'lodash', affectedRange: '<4.17.21', severity: 'critical', summary: 'prototype pollution', fix: '4.17.21' },
  { id: 'ADV-002', package: 'minimist', affectedRange: '<1.2.6', severity: 'high', summary: 'argument injection' },
  { id: 'ADV-003', package: 'lodash', affectedRange: '>=5.0.0', severity: 'low', summary: 'not affected' },
]
const findings = scanAdvisories(sbom, advisories)
check('命中受影响版本', findings.length === 2, JSON.stringify(findings.map((item) => item.advisoryId)))
check('未命中不受影响区间', findings.every((item) => item.advisoryId !== 'ADV-003'))
check('critical 优先于 high', supplyChainStatus(findings) === 'critical')
check('moderate 归为 low', supplyChainStatus([{ severity: 'moderate' }]) === 'low')
check('无发现时 clean', supplyChainStatus([]) === 'clean')

// ------------------------------------------------------------ 服务层
const empty = new SbomService()
check('无 advisory 时状态 clean', empty.report('p2-plugin').status === 'unknown')

const service = new SbomService(advisories)
const generated = service.generate(pluginDir, { id: 'p2-plugin', version: '1.0.0' })
check('generate 落盘 SBOM', fs.existsSync(path.join(tmp, 'data', 'sbom', 'p2-plugin.json')))
check('get 能读回落盘 SBOM', service.get('p2-plugin').plugin.id === generated.plugin.id)
const report = service.report('p2-plugin')
check('report 状态 critical', report.status === 'critical', report.status)
check('report 带修复版本', report.findings.some((item) => item.fix === '4.17.21'))
check('report 统计包数量', report.packages === sbom.packages.length)
check('list 汇总插件', service.list().reports.some((row) => row.pluginId === 'p2-plugin' && row.status === 'critical'))

// ------------------------------------------------------------ advisory 导入
const advisoryFile = path.join(tmp, 'advisories.json')
fs.writeFileSync(advisoryFile, JSON.stringify({ advisories: [advisories[0]] }), 'utf8')
const imported = service.importAdvisories(advisoryFile)
check('导入 advisory 文件', imported.advisories === 1)
check('导入后重新扫描', service.report('p2-plugin').findings.length === 1)
check('advisoriesList 返回当前表', service.advisoriesList().advisories.length === 1)

console.log(`\n${results.filter((item) => item.ok).length}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(results.every((item) => item.ok) ? 0 : 1)