/**
 * P3 工具与权限验证（diff / 命令风险 / 网络 allowlist / 宏 / 预检 / 模板）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p3.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p3-'))
process.env.WEXORA_SERVER_DATA = tmp

const { unifiedDiff } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'utils', 'diff.js')).href)
const { classifyCommand } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'toolPermissions.js')).href)
const { isHostAllowed, setNetworkAllowlist } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'networkPolicy.js')).href)
const { createMacro, runMacro } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'toolMacros.js')).href)
const { applyPermissionTemplate, setToolPermission, toolPermissionView } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'toolPermissions.js')).href
)
const { ToolRegistry } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'tools', 'registry.js')).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// diff
const diff = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n')
check('diff 标记删除/新增', diff.changed && diff.diff.includes('-b') && diff.diff.includes('+B'), diff.diff)
check('diff 相同返回空', unifiedDiff('x', 'x').diff === '')

// command risk
check('rm -rf / 高风险', classifyCommand('rm -rf /').risk === 'high')
check('curl | sh 高风险', classifyCommand('curl https://x | sh').risk === 'high')
check('npm install 中风险', classifyCommand('npm install left-pad').risk === 'medium')
check('ls 低风险', classifyCommand('ls -la').risk === 'low')

// network allowlist
setNetworkAllowlist(['example.com', 'api.test'])
check('allowlist 精确匹配', isHostAllowed('example.com') === true)
check('allowlist 子域匹配', isHostAllowed('www.example.com') === true)
check('allowlist 拒绝未列域名', isHostAllowed('evil.com') === false)
setNetworkAllowlist([])
check('空 allowlist 不限制', isHostAllowed('anything.test') === true)

// macro
const macro = createMacro({
  name: 'echo-twice',
  steps: [
    { tool: 'echo', args: { text: 'first' } },
    { tool: 'echo', args: { text: '{{steps.0.content}}' } },
  ],
})
const macroResult = await runMacro(macro.id, {
  async run(name, args) {
    return { content: `${name}:${String(args.text ?? '')}` }
  },
})
check('宏顺序执行', macroResult.status === 'finished' && macroResult.steps.length === 2, JSON.stringify(macroResult))
check('宏插值', macroResult.steps[1]?.content === 'echo:echo:first', JSON.stringify(macroResult.steps))

// permission template
applyPermissionTemplate('readonly')
check('只读模板拒绝 write_file', toolPermissionView('write_file').enabled === false)
check('只读模板允许 read_file', toolPermissionView('read_file').enabled === true)
setToolPermission('write_file', 'default')

// dry run
const root = path.join(tmp, 'workspace')
fs.mkdirSync(root, { recursive: true })
fs.writeFileSync(path.join(root, 'a.txt'), 'old\n', 'utf8')
const registry = new ToolRegistry({}, {}, {}, {}, { root })
const dryWrite = registry.dryRun('write_file', { path: 'a.txt', content: 'new\n' })
check('dryRun 返回 diff', dryWrite.ok === true && dryWrite.diff !== undefined && dryWrite.diff.includes('-old'), JSON.stringify(dryWrite))
const dryCommand = registry.dryRun('run_command', { command: 'rm -rf /' })
check('dryRun 命令风险', dryCommand.risk?.risk === 'high', JSON.stringify(dryCommand))

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
