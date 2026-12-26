/**
 * 参数级权限规则验证（P0-05）。
 *
 * 用法：node server/scripts/verify-rules.mjs
 *
 * 直接 bundle `services/toolPermissions.ts`（不依赖 dist / 数据目录），
 * 覆盖 deny > ask > allow 的优先级、命令名匹配、规则删除与序列化。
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
    sourcefile: 'verify-rules-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
})
const {
  applyPermissionTemplate,
  checkExecutionGate,
  evaluatePermissionRules,
  listPermissionRules,
  removePermissionRule,
  resetToolPermission,
  restorePermissionRules,
  serializePermissionRules,
  setPermissionRule,
  setSessionAccessMode,
} = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

restorePermissionRules('{"rules":[]}')

// 1. deny 规则：命令完整串与命令名都能命中。
const deny = setPermissionRule({ tool: 'run_command', effect: 'deny', pattern: 'rm -rf *', reason: '危险删除' })
let gate = checkExecutionGate('run_command', undefined, { command: 'rm -rf /' })
check('deny 规则拦下 rm -rf /', gate.ok === false && gate.code === 'TOOL_DENIED', JSON.stringify(gate))
gate = checkExecutionGate('run_command', undefined, { command: 'rm -rf /tmp/x' })
check('deny 规则按通配符拦下', gate.ok === false && gate.code === 'TOOL_DENIED', JSON.stringify(gate))
gate = checkExecutionGate('run_command', undefined, { command: 'echo hi' })
check('未命中 deny 时回落到工具级审批', gate.ok === false && gate.code === 'TOOL_APPROVAL_REQUIRED', JSON.stringify(gate))

// 2. allow 规则：命中后跳过审批。
setPermissionRule({ tool: 'run_command', effect: 'allow', pattern: 'echo *' })
gate = checkExecutionGate('run_command', undefined, { command: 'echo hi' })
check('allow 规则放行 echo *', gate.ok === true, JSON.stringify(gate))

// 3. ask 规则：命中后要求审批。
setPermissionRule({ tool: 'write_file', effect: 'ask', pattern: '*.txt', reason: '写文本文件需确认' })
gate = checkExecutionGate('write_file', undefined, { path: 'notes.txt', content: 'x' })
check('ask 规则要求审批', gate.ok === false && gate.code === 'TOOL_APPROVAL_REQUIRED', JSON.stringify(gate))
gate = checkExecutionGate('write_file', undefined, { path: 'notes.md', content: 'x' })
check('ask 规则未命中时回落到工具级审批', gate.ok === false && gate.code === 'TOOL_APPROVAL_REQUIRED', JSON.stringify(gate))

// 4. deny 永远优先于 allow。
const allowRm = setPermissionRule({ tool: 'run_command', effect: 'allow', pattern: 'rm *' })
gate = checkExecutionGate('run_command', undefined, { command: 'rm -rf /' })
check('deny 优先于 allow', gate.ok === false && gate.code === 'TOOL_DENIED', JSON.stringify(gate))

// 5. 删除 deny / allow 规则后回落到工具级审批。
removePermissionRule(deny.id)
removePermissionRule(allowRm.id)
gate = checkExecutionGate('run_command', undefined, { command: 'rm -rf /' })
check('删除 deny 规则后不再拦截', gate.ok === false && gate.code === 'TOOL_APPROVAL_REQUIRED', JSON.stringify(gate))

// 6. 序列化 / 恢复。
const serialized = serializePermissionRules()
restorePermissionRules(serialized)
check('规则序列化后可恢复', listPermissionRules().length >= 2, `count=${listPermissionRules().length}`)
const hit = evaluatePermissionRules('run_command', { command: 'echo hi' })
check('evaluatePermissionRules 返回 allow', hit?.effect === 'allow', JSON.stringify(hit))

// 7. 完全权限下 deny 仍然生效。
restorePermissionRules('{"rules":[]}')
setPermissionRule({ tool: 'run_command', effect: 'deny', pattern: 'format *' })
setSessionAccessMode('session-danger', 'danger-full-access')
const gateDanger = checkExecutionGate('run_command', 'session-danger', { command: 'format C:' })
check('danger-full-access 下 deny 仍生效', gateDanger.ok === false && gateDanger.code === 'TOOL_DENIED', JSON.stringify(gateDanger))

// 8. T-13：权限模板按 category 全量生成。
restorePermissionRules('{"rules":[]}')
setSessionAccessMode('tpl-test', 'workspace-write')
const tplReadonly = applyPermissionTemplate('readonly')
check('readonly 模板覆盖全部已知工具', tplReadonly.applied >= 50 && Array.isArray(tplReadonly.skipped), JSON.stringify(tplReadonly))
const roPatch = checkExecutionGate('apply_patch', 'tpl-test', { patch: '*** Begin Patch\n*** End Patch' })
const roCommit = checkExecutionGate('git_commit', 'tpl-test', { message: 'x' })
check('readonly 模板下 apply_patch 返回 TOOL_DENIED', roPatch.ok === false && roPatch.code === 'TOOL_DENIED', JSON.stringify(roPatch))
check('readonly 模板下 git_commit 返回 TOOL_DENIED', roCommit.ok === false && roCommit.code === 'TOOL_DENIED', JSON.stringify(roCommit))

applyPermissionTemplate('office')
const offCmd = checkExecutionGate('run_command', 'tpl-test', { command: 'echo hi' })
const offPatch = checkExecutionGate('apply_patch', 'tpl-test', { patch: '*** Begin Patch\n*** End Patch' })
check('office 模板下 run_command 返回 TOOL_DENIED', offCmd.ok === false && offCmd.code === 'TOOL_DENIED', JSON.stringify(offCmd))
check('office 模板下 apply_patch 返回 TOOL_APPROVAL_REQUIRED', offPatch.ok === false && offPatch.code === 'TOOL_APPROVAL_REQUIRED', JSON.stringify(offPatch))

applyPermissionTemplate('dev')
for (const name of ['apply_patch', 'git_commit', 'run_command']) resetToolPermission(name)
restorePermissionRules('{"rules":[]}')

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
