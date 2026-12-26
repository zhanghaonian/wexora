/**
 * P6 MCP / 技能 / 插件生态验证（resources/prompts/roots、技能渐进披露、市场）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p6.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p6-'))
process.env.WEXORA_SERVER_DATA = tmp

const { McpSession } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'mcp', 'client.js')).href)
const { SkillService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'skills.js')).href)
const { listSkillMarket, findSkillMarketEntry } = await import(
  pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'skillMarket.js')).href
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// MCP resources / prompts / roots
const mockServer = path.join(SERVER_ROOT, 'scripts', 'mock-mcp-server.mjs')
const session = McpSession.forStdio(process.execPath, [mockServer], {})
let rootsSeen = false
session.setRequestHandler(async (method) => {
  if (method === 'roots/list') {
    rootsSeen = true
    return { roots: [{ uri: 'file:///tmp', name: 'workspace' }] }
  }
  throw new Error(`unsupported: ${method}`)
})
await session.initialize()
const tools = await session.listTools()
check('MCP tools/list', tools.some((tool) => tool.name === 'echo'), JSON.stringify(tools))
const echo = await session.callTool('echo', { text: 'p6' })
check('MCP tools/call', JSON.stringify(echo).includes('p6'), JSON.stringify(echo))
const resources = await session.listResources()
check('MCP resources/list', resources.some((item) => item.uri === 'mock://greeting'), JSON.stringify(resources))
const resource = await session.readResource('mock://greeting')
check('MCP resources/read', JSON.stringify(resource).includes('hello from mock'), JSON.stringify(resource))
const prompts = await session.listPrompts()
check('MCP prompts/list', prompts.some((item) => item.name === 'greet'), JSON.stringify(prompts))
const prompt = await session.getPrompt('greet')
check('MCP prompts/get', JSON.stringify(prompt).includes('Hello from prompt'), JSON.stringify(prompt))
check('MCP roots/list 请求被处理', rootsSeen)
await session.close()

// 技能渐进式披露
const skills = new SkillService()
const longBody = `## 步骤\n${'这是很长的技能正文。'.repeat(200)}`
const skill = skills.create({
  name: 'p6-skill',
  description: 'P6 渐进披露测试',
  instruction: longBody,
  triggers: ['p6'],
  allowed_tools: ['read_file'],
  version: '1.2.0',
  dependencies: ['base'],
  permissions: ['fs'],
})
const promptText = skills.buildPrompt('p6 测试')
check('技能摘要注入', promptText.includes('P6 渐进披露测试'), promptText.slice(0, 200))
check('技能正文不注入', !promptText.includes('这是很长的技能正文'), promptText.slice(0, 200))
const loaded = skills.load(skill.id)
check('skill 工具加载全文', loaded.content.includes('这是很长的技能正文'))
check('技能版本/依赖/权限', skill.version === '1.2.0' && skill.dependencies.includes('base') && skill.permissions.includes('fs'))
check('技能统计', skills.stats().total >= 1)

// 技能市场
const market = listSkillMarket()
check('技能市场模板', market.length >= 4, `count=${market.length}`)
check('技能市场查找', findSkillMarketEntry('code-review')?.name === 'code-review')

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
