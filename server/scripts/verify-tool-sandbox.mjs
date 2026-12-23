/**
 * 工具执行沙箱验证（P0-1）。
 *
 * 用法：
 *   node server/scripts/verify-tool-sandbox.mjs
 *
 * 断言 `run_command` 真的走了 `wexora-sandbox.exe`（Job Object 辅助进程），
 * 而不是静默回退到普通 spawn：
 *   1. 起一条 3 秒的命令，期间用 tasklist 查辅助进程是否存在；
 *   2. `WEXORA_TOOL_SANDBOX=0` 时辅助进程不出现（显式关闭生效）；
 *   3. 超时杀进程树：辅助进程与它的子进程一起消失。
 *
 * 实现说明：registry.ts 是 TypeScript，用仓库自带的 esbuild 在内存里打包
 * （与 verify-tools.mjs 同一套做法），工作区放在临时目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-tool-sandbox-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

const result = esbuild.buildSync({
  stdin: {
    contents:
      "import { ToolRegistry } from './registry.ts'; export { ToolRegistry };\n" +
      "export * from '../services/toolPermissions.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src', 'tools'),
    loader: 'ts',
    sourcefile: 'verify-tool-sandbox-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'sandbox', 'index.js')).href) },
})
const { ToolRegistry, grantApproval } =
  await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

function helperProcesses() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq wexora-sandbox.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    })
    return out.split('\n').filter((line) => line.includes('wexora-sandbox.exe')).length
  } catch {
    return -1
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  const registry = new ToolRegistry({}, {}, {}, {}, { root: tmp })
  grantApproval('run_command')

  // ---- 1. 默认走沙箱 ----
  delete process.env.WEXORA_TOOL_SANDBOX
  const slow = registry.run('run_command', {
    command: `${process.execPath} -e "setTimeout(function(){}, 3000)"`,
    timeout_ms: 20_000,
  })
  // 等命令起来之后再查进程表。
  await sleep(1_200)
  const during = helperProcesses()
  check('默认启用 OS 沙箱（辅助进程存在）', during > 0, `tasklist 计数=${during}`)
  const outcome = await slow
  check('沙箱内命令正常执行', outcome.isError !== true, JSON.stringify(outcome.output ?? outcome))
  await sleep(300)
  const after = helperProcesses()
  check('命令结束后辅助进程退出', after === 0, `tasklist 计数=${after}`)

  // ---- 2. 显式关闭 ----
  process.env.WEXORA_TOOL_SANDBOX = '0'
  const slowOff = registry.run('run_command', {
    command: `${process.execPath} -e "setTimeout(function(){}, 3000)"`,
    timeout_ms: 20_000,
  })
  await sleep(1_200)
  const duringOff = helperProcesses()
  check('WEXORA_TOOL_SANDBOX=0 时不走沙箱', duringOff === 0, `tasklist 计数=${duringOff}`)
  const outcomeOff = await slowOff
  check('关闭沙箱后命令仍能执行', outcomeOff.isError !== true, JSON.stringify(outcomeOff.output ?? outcomeOff))
  delete process.env.WEXORA_TOOL_SANDBOX

  // ---- 3. 超时杀进程树 ----
  const timedOut = await registry.run('run_command', {
    command: `${process.execPath} -e "setTimeout(function(){}, 30000)"`,
    timeout_ms: 800,
  })
  check('超时返回 TIMEOUT', timedOut.isError === true && timedOut.error?.code === 'TIMEOUT', JSON.stringify(timedOut.error))
  await sleep(500)
  check('超时后辅助进程已退出', helperProcesses() === 0, `tasklist 计数=${helperProcesses()}`)
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败可忽略 */
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)