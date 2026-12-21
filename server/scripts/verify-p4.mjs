/**
 * P4 子智能体 / 多智能体验证（编排 + 模板）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p4.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p4-'))
process.env.WEXORA_SERVER_DATA = tmp

const { runOrchestration } = await import(path.join(SERVER_ROOT, 'dist', 'services', 'orchestrator.js'))
const {
  findSubagentTemplate,
  listSubagentTemplates,
  createSubagentTemplate,
} = await import(path.join(SERVER_ROOT, 'dist', 'services', 'subagentTemplates.js'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// 编排：两个角色，第二个输出 [done]
const calls = []
const result = await runOrchestration({
  task: '设计一个本地记忆系统',
  roles: [
    { name: '研究员', prompt: '收集事实' },
    { name: '审查员', prompt: '检查并结束' },
  ],
  maxRounds: 2,
  runner: async ({ role, transcript, round }) => {
    calls.push({ role: role.name, round, hasTask: transcript.includes('本地记忆系统') })
    return role.name === '审查员' ? '方案可行 [done]' : '事实：需要混合检索'
  },
})
check('编排完成', result.status === 'finished' && result.rounds === 1, JSON.stringify(result))
check('编排角色顺序', calls.length === 2 && calls[0]?.role === '研究员' && calls[1]?.role === '审查员', JSON.stringify(calls))
check('编排上下文传递', calls.every((call) => call.hasTask), JSON.stringify(calls))
check('编排 transcript 含角色', result.transcript.includes('研究员') && result.transcript.includes('审查员'))

// 模板
const templates = listSubagentTemplates()
check('内置模板 4 个', templates.length >= 4, `count=${templates.length}`)
check('researcher 模板存在', findSubagentTemplate('researcher')?.name === 'researcher')
check('implementer 工具面裁剪', (findSubagentTemplate('implementer')?.tools ?? []).includes('edit_file'))
const custom = createSubagentTemplate({ name: 'p4-custom', prompt: '自定义角色', tools: ['read_file'] })
check('自定义模板创建', custom.name === 'p4-custom' && findSubagentTemplate('p4-custom') !== undefined)

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
