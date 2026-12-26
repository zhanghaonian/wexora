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
const { ToolRegistry, grantApproval, setSessionAccessMode, runWithAccessModeSession } =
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

/**
 * 轮询等待辅助进程归零，并记录窗口内出现过的最大计数。
 *
 * 为什么不能只 `sleep(300)` 查一次：进程回收受机器负载影响，这条脚本在
 * `verify:all` 链里排在第 10 位，前面刚跑完十几条会起子进程的用例，
 * 固定 sleep 会抖成假失败（现象：`✗ 命令结束后辅助进程退出 — tasklist 计数=1`，
 * 单独跑却 13/13）。断言本身不变——仍然是「命令结束后辅助进程退出」，
 * 只是把「300ms 内一定退出」换成「3s 内退出」，这才是真正想验的东西。
 */
async function waitHelperGone(timeoutMs = 3_000) {
  const started = Date.now()
  let seen = 0
  for (;;) {
    const count = helperProcesses()
    if (count > seen) seen = count
    if (count === 0) return { gone: true, seen, waitedMs: Date.now() - started }
    if (Date.now() - started >= timeoutMs) return { gone: false, seen, waitedMs: timeoutMs }
    await sleep(100)
  }
}

try {
  const registry = new ToolRegistry({}, {}, {}, {}, { root: tmp })
  grantApproval('run_command')

  // ---- 1. 默认走沙箱 ----
  delete process.env.WEXORA_TOOL_SANDBOX
  // 用 cmd 内建命令计时，不依赖 process.execPath：本仓库的 `node` 可能是
  // Electron 壳的 shim（process.execPath 指向 .exe），拿它当解释器会直接失败。
  const SLOW = 'ping -n 4 127.0.0.1 > nul'
  const SLOWER = 'ping -n 30 127.0.0.1 > nul'
  const slow = registry.run('run_command', {
    command: SLOW,
    timeout_ms: 20_000,
  })
  // 等命令起来之后再查进程表。
  await sleep(1_200)
  const during = helperProcesses()
  check('默认启用 OS 沙箱（辅助进程存在）', during > 0, `tasklist 计数=${during}`)
  const outcome = await slow
  check('沙箱内命令正常执行', outcome.isError !== true, JSON.stringify(outcome.output ?? outcome))
  await sleep(300)
  const after = await waitHelperGone()
  check('命令结束后辅助进程退出', after.gone, `tasklist 计数=${after.seen}，等待 ${after.waitedMs}ms`)

  // ---- 2. 显式关闭 ----
  process.env.WEXORA_TOOL_SANDBOX = '0'
  const slowOff = registry.run('run_command', {
    command: SLOW,
    timeout_ms: 20_000,
  })
  await sleep(1_200)
  // 窗口内一次都不该出现辅助进程（比单点采样更强：出现后立刻退出也会被看见）。
  const off = await waitHelperGone(2_000)
  check('WEXORA_TOOL_SANDBOX=0 时不走沙箱', off.seen === 0, `tasklist 计数=${off.seen}`)
  const outcomeOff = await slowOff
  check('关闭沙箱后命令仍能执行', outcomeOff.isError !== true, JSON.stringify(outcomeOff.output ?? outcomeOff))
  delete process.env.WEXORA_TOOL_SANDBOX

  // ---- 3. 超时杀进程树 ----
  const timedOut = await registry.run('run_command', {
    command: SLOWER,
    timeout_ms: 800,
  })
  check('超时返回 TIMEOUT', timedOut.isError === true && timedOut.error?.code === 'TIMEOUT', JSON.stringify(timedOut.error))
  await sleep(500)
  const timedOutGone = await waitHelperGone()
  check('超时后辅助进程已退出', timedOutGone.gone, `tasklist 计数=${timedOutGone.seen}，等待 ${timedOutGone.waitedMs}ms`)

  // ---- 4. G-1：工作区写入限制 ----
  // registry 的根就是 tmp，所以「工作区内」= tmp 下，「工作区外」= 另一个
  // 独立临时目录。三种模式各跑一次真实写入。
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-outside-'))
  const probe = (target) => `echo probe > "${target}"`
  const runAs = (mode, sessionId, command) =>
    runWithAccessModeSession(sessionId, () => {
      // 审批记录按会话存放，必须在同一个 ALS 上下文里授予。
      grantApproval('run_command', sessionId)
      return registry.run('run_command', { command, timeout_ms: 20_000 })
    })

  // 4.1 workspace-write：工作区内可写
  setSessionAccessMode('sbx-ws', 'workspace-write')
  const insideFile = path.join(tmp, 'inside.txt')
  const insideOut = await runAs('workspace-write', 'sbx-ws', probe(insideFile))
  check(
    'workspace-write：工作区内可写',
    insideOut.isError !== true && fs.existsSync(insideFile),
    `isError=${insideOut.isError} exists=${fs.existsSync(insideFile)} output=${JSON.stringify(insideOut.output ?? insideOut).slice(0, 300)}`,
  )

  // 4.2 workspace-write：工作区外被拒
  const outsideFile = path.join(outside, 'outside.txt')
  const outsideOut = await runAs('workspace-write', 'sbx-ws', probe(outsideFile))
  check(
    'workspace-write：工作区外被拒',
    !fs.existsSync(outsideFile),
    `文件不应存在；isError=${outsideOut.isError} output=${JSON.stringify(outsideOut.output ?? outsideOut).slice(0, 160)}`,
  )

  // 4.3 read-only：工作区内也被拒
  setSessionAccessMode('sbx-ro', 'read-only')
  const roFile = path.join(tmp, 'readonly.txt')
  const roOut = await runAs('read-only', 'sbx-ro', probe(roFile))
  check(
    'read-only：工作区内写入被拒',
    !fs.existsSync(roFile),
    `文件不应存在；isError=${roOut.isError} output=${JSON.stringify(roOut.output ?? roOut).slice(0, 160)}`,
  )

  // 4.4 danger-full-access：不受限。注意默认会话模式是 workspace-write
  // （`DEFAULT_SESSION_ACCESS_MODE`），必须显式设回 danger-full-access。
  setSessionAccessMode('sbx-full', 'danger-full-access')
  const fullFile = path.join(outside, 'full.txt')
  const fullOut = await runAs('danger-full-access', 'sbx-full', probe(fullFile))
  check(
    'danger-full-access：工作区外可写',
    fullOut.isError !== true && fs.existsSync(fullFile),
    `isError=${fullOut.isError} exists=${fs.existsSync(fullFile)} output=${JSON.stringify(fullOut.output ?? fullOut).slice(0, 300)}`,
  )
// ---- 5. T-5：孙进程不能靠 `start /b` 脱离作业 ----
  // `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` 允许作业内进程把子进程放到作业外，
  // 于是 `KILL_ON_JOB_CLOSE` 收不到它。这里让孙进程延迟写一个**工作区内**的
  // 标记文件（工作区内可写，排除「写被拒」造成的假通过）：
  //   5.1 关闭沙箱（普通 spawn）→ 标记出现，证明这条路径本身能跑通；
  //   5.2 打开沙箱 + 超时杀进程树 → 标记必须**不**出现。
  const escapeMarker = path.join(tmp, 'grandchild.txt')
  const escapeCommand = `start /b cmd /c "ping -n 6 127.0.0.1>nul & echo escaped>${escapeMarker}"`
  process.env.WEXORA_TOOL_SANDBOX = '0'
  await registry.run('run_command', { command: escapeCommand, timeout_ms: 20_000 })
  await sleep(7_000)
  const controlSaw = fs.existsSync(escapeMarker)
  check('T-5 对照组：孙进程确实能延迟写入', controlSaw, `标记未出现：${escapeMarker}`)
  try {
    fs.rmSync(escapeMarker, { force: true })
  } catch {
    /* 忽略 */
  }
  delete process.env.WEXORA_TOOL_SANDBOX
  const escapeOut = await registry.run('run_command', { command: escapeCommand, timeout_ms: 800 })
  await sleep(7_000)
  check(
    'T-5 孙进程随作业一起被回收',
    !fs.existsSync(escapeMarker),
    `标记不应出现；isError=${escapeOut.isError} code=${escapeOut.error?.code ?? ''}`,
  )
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