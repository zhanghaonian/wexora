/**
 * MCP 与技能功能验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-mcp-skills.mjs
 *
 * 覆盖：
 *   - MCP：stdio 握手 / tools/list / tools/call / isError / 通知（tools/list_changed）；
 *   - MCP：结果归一化（content 数组 / structuredContent / isError）；
 *   - 技能：frontmatter 元数据 / 搜索 / 启停 / 复制 / 导出 / 校验 / 依赖 / permissions。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-mcp-skills-'))
process.env.WEXORA_SERVER_DATA = tmp

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- mock MCP server
const mockPath = path.join(tmp, 'mock-mcp.mjs')
fs.writeFileSync(
  mockPath,
  [
    "import readline from 'node:readline'",
    "const rl = readline.createInterface({ input: process.stdin })",
    'function send(message) { process.stdout.write(JSON.stringify(message) + "\\n") }',
    'rl.on("line", (line) => {',
    '  if (line.trim().length === 0) return',
    '  const message = JSON.parse(line)',
    '  if (message.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: true }, serverInfo: { name: "mock", version: "1.0.0" } } })',
    '    setTimeout(() => send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }), 30)',
    '    return',
    '  }',
    '  if (message.method === "notifications/initialized") return',
    '  if (message.method === "tools/list") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } })',
    '    return',
    '  }',
    '  if (message.method === "tools/call") {',
    '    const name = message.params?.name',
    '    if (name === "fail") {',
    '      send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "boom" }], isError: true } })',
    '    } else {',
    '      const text = String(message.params?.arguments?.text ?? "")',
    '      send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "echo:" + text }] } })',
    '    }',
    '    return',
    '  }',
    '  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } })',
    '})',
  ].join('\n'),
  'utf8',
)

// ---------------------------------------------------------------- MCP
try {
  const { McpSession } = await load('mcp/client.js')
  const session = McpSession.forStdio(process.execPath, [mockPath], {})
  let notified = false
  session.setNotificationHandler((method) => {
    if (method === 'notifications/tools/list_changed') notified = true
  })
  await session.initialize()
  const tools = await session.listTools()
  check('MCP tools/list', tools.length === 1 && tools[0]?.name === 'echo', JSON.stringify(tools))
  const result = await session.callTool('echo', { text: 'hi' })
  check('MCP tools/call', JSON.stringify(result).includes('echo:hi'), JSON.stringify(result))
  const failed = await session.callTool('fail', {})
  check('MCP isError 透传', failed?.isError === true, JSON.stringify(failed))
  await new Promise((resolve) => setTimeout(resolve, 120))
  check('MCP tools/list_changed 通知', notified)
  await session.close()
} catch (error) {
  check('MCP stdio 会话', false, String(error))
}

try {
  const { normalizeMcpResult } = await load('tools/registry.js')
  const text = normalizeMcpResult({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })
  check('MCP 结果归一化 text', text.content === 'a\nb' && text.isError === false, JSON.stringify(text))
  const image = normalizeMcpResult({ content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] })
  check('MCP 结果归一化 image', image.content.includes('[image image/png]'), image.content)
  const structured = normalizeMcpResult({ content: [], structuredContent: { ok: true } })
  check('MCP 结果归一化 structured', structured.content.includes('"ok":true'), structured.content)
  const error = normalizeMcpResult({ content: [{ type: 'text', text: 'boom' }], isError: true })
  check('MCP 结果归一化 isError', error.isError === true, JSON.stringify(error))
} catch (error) {
  check('MCP 结果归一化', false, String(error))
}

// ---------------------------------------------------------------- 技能
try {
  const { SkillService, parseSkillMarkdown } = await load('services/skills.js')
  const parsed = parseSkillMarkdown(
    '---\nname: test\ndescription: d\nlicense: MIT\nauthor: me\nhomepage: https://x\nmetadata:\n  foo: bar\n---\nbody',
  )
  check('技能 frontmatter 元数据', parsed.license === 'MIT' && parsed.author === 'me' && parsed.metadata?.foo === 'bar', JSON.stringify(parsed))

  const skills = new SkillService()
  const a = skills.create({ name: 's1', description: 'alpha', tags: ['x'] })
  const b = skills.create({ name: 's2', description: 'beta', tags: ['y'] })
  const search = skills.search('alpha')
  check('技能搜索', search.skills.length === 1 && search.skills[0]?.name === 's1', JSON.stringify(search.skills.map((item) => item.name)))
  const filtered = skills.search('', { tag: 'y' })
  check('技能标签过滤', filtered.skills.length === 1 && filtered.skills[0]?.name === 's2', JSON.stringify(filtered.skills.map((item) => item.name)))
  const enabled = skills.setEnabled(a.id, false)
  check('技能启停', enabled.enabled === false)
  const dup = skills.duplicate(a.id, 's1-copy')
  check('技能复制', dup.name === 's1-copy' && dup.id !== a.id, JSON.stringify(dup))
  const exported = skills.exportSkill(a.id)
  check('技能导出', exported.markdown.includes('name: s1') && exported.filename === 's1.md', exported.filename)
  const validated = skills.validate('---\nname: v\ndescription: d\n---\nbody')
  check('技能校验', validated.ok === true, JSON.stringify(validated))
  const invalid = skills.validate('---\nname: v\n---\n')
  check('技能校验失败', invalid.ok === false, JSON.stringify(invalid))
  const deps = skills.validateDependencies()
  check('技能依赖检查', Array.isArray(deps.missing), JSON.stringify(deps))

  // 常驻技能（无触发词）会一直命中，先清掉，避免它们让 permissions 约束失效。
  skills.remove(a.id)
  skills.remove(b.id)
  skills.remove(dup.id)
  const perm = skills.create({ name: 'perm', description: 'p', triggers: ['perm'], permissions: ['fs'] })
  const constraint = skills.allowedToolsFor('perm')
  check(
    '技能 permissions → 工具面',
    constraint.constrained === true && constraint.allowed.includes('read_file') && !constraint.allowed.includes('run_command'),
    JSON.stringify(constraint),
  )
  skills.remove(perm.id)
} catch (error) {
  check('技能管理增强', false, String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
