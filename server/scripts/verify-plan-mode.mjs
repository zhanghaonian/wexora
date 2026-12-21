/**
 * 计划模式门禁验证（P1-03）。
 *
 * 用法：node server/scripts/verify-plan-mode.mjs
 *
 * 直接 bundle `services/toolPermissions.ts`，不依赖 dist / 数据目录。
 */
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild。请先 npm install。')
  process.exit(2)
}

const result = esbuild.buildSync({
  stdin: {
    contents: "export * from '../services/toolPermissions.ts'",
    resolveDir: path.join(SERVER_ROOT, 'src', 'tools'),
    loader: 'ts',
    sourcefile: 'verify-plan-mode-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
})
const { checkExecutionGate, setPlanMode } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

setPlanMode('s-plan', true)
let gate = checkExecutionGate('write_file', 's-plan', { path: 'a.txt', content: 'x' })
check('计划模式拦下 write_file', gate.ok === false && gate.code === 'TOOL_PLAN_MODE', JSON.stringify(gate))
gate = checkExecutionGate('run_command', 's-plan', { command: 'echo hi' })
check('计划模式拦下 run_command', gate.ok === false && gate.code === 'TOOL_PLAN_MODE', JSON.stringify(gate))
gate = checkExecutionGate('read_file', 's-plan', { path: 'a.txt' })
check('计划模式允许 read_file', gate.ok === true, JSON.stringify(gate))
gate = checkExecutionGate('plan_mode', 's-plan', { active: false })
check('计划模式允许 plan_mode', gate.ok === true, JSON.stringify(gate))

setPlanMode('s-plan', false)
gate = checkExecutionGate('write_file', 's-plan', { path: 'a.txt', content: 'x' })
check('退出计划模式后回落到审批', gate.ok === false && gate.code === 'TOOL_APPROVAL_REQUIRED', JSON.stringify(gate))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
