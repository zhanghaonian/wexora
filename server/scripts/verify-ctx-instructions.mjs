/**
 * X-7 项目指令候选链 / 预算 / 嵌套发现 / 审计验证。
 *
 * 用法（先 `npm run build:server`）：
 *   node server/scripts/verify-ctx-instructions.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ctx-instr-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')
process.env.WEXORA_INSTRUCTION_USER_FILE = path.join(tmp, 'user-AGENTS.md')
fs.mkdirSync(process.env.WEXORA_SERVER_DATA, { recursive: true })

const fromDist = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms))
async function waitIdle(sessions, sid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rec = sessions.records.find((r) => r.sessionId === sid)
    if (rec !== undefined && !rec.running) return
    await sleep(30)
  }
  throw new Error('waitIdle 超时')
}

try {
  const [{ SessionService }, ifMod, cbMod] = await Promise.all([
    fromDist('services/sessions.js'),
    fromDist('services/instructionFiles.js'),
    fromDist('services/contextBudget.js'),
  ])

  // (a) 500KB AGENTS.md：loadInstructionChain 截断 + 注入后 system estimateTokens <= 12_000
  const wsA = path.join(tmp, 'ws-a')
  fs.mkdirSync(wsA, { recursive: true })
  fs.writeFileSync(path.join(wsA, '.git'), '', 'utf8')
  const hugeBody = '这里是一条项目编码规范说明，要求保持函数简短、命名清晰、补充单元测试。\n'.repeat(12_000)
  fs.writeFileSync(path.join(wsA, 'AGENTS.md'), `${hugeBody}\n## Contract\n不可提升为特权的约定正文\n`, 'utf8')

  const loadedA = ifMod.loadInstructionChain({ cwd: wsA, rootDir: wsA, maxBytes: 48_000 })
  const agentsInChain = loadedA.chain.find((item) => item.path === path.join(wsA, 'AGENTS.md'))
  check('(a) 500KB AGENTS.md 被 maxBytes=48KB 预算截断并保留最具体文件', agentsInChain !== undefined && agentsInChain.truncated === true && loadedA.totalBytes <= 48_000, JSON.stringify({ totalBytes: loadedA.totalBytes, truncated: agentsInChain?.truncated }))

  const captured = []
  const executor = {
    async *chatStream(req) {
      captured.push(req)
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const mkSessions = () => {
    const s = new SessionService(executor, {
      skillsPrompt: () => '',
      memoryPrompt: () => '',
      botPrompt: () => '',
      agentPreset: () => undefined,
      tools: { run: async () => ({ content: 'file body' }) },
      toolList: () => [],
    })
    s.setProjectChannelProvider(() => 'developer')
    return s
  }
  const sessionsA = mkSessions()
  const sidA = sessionsA.create({ cwd: wsA, title: '大指令测试' }).sessionId
  sessionsA.selectModel(sidA, 'openai', 'gpt-4.1')
  await sessionsA.prompt(sidA, { content: [{ type: 'text', text: '你好' }] })
  await waitIdle(sessionsA, sidA)
  const sysMsg = (captured[0]?.messages ?? []).find((m) => m.role === 'system')
  const sysTokens = cbMod.estimateTokens(sysMsg?.content ?? '')
  check('(a) 500KB AGENTS.md 注入后 estimateTokens(system) <= 12_000', sysMsg !== undefined && sysTokens <= 12_000, `systemTokens=${sysTokens}`)

  // (b) 同目录 WEXORA.md + AGENTS.md 内容不同时两者都进 chain
  const wsB = path.join(tmp, 'ws-b')
  fs.mkdirSync(path.join(wsB, 'packages', 'app'), { recursive: true })
  fs.writeFileSync(path.join(wsB, '.git'), '', 'utf8')
  fs.writeFileSync(path.join(wsB, 'WEXORA.md'), '## guidance\nWEXORA-MARKER-001 专属规范', 'utf8')
  fs.writeFileSync(path.join(wsB, 'AGENTS.md'), '## guidance\nAGENTS-MARKER-002 通用规范\n## Contract\nPRIVILEGE-CONTRACT\n', 'utf8')
  const chainB = ifMod.loadInstructionChain({ cwd: wsB, rootDir: wsB, includeUserLevel: false })
  check('(b) 同目录 WEXORA.md 与 AGENTS.md 内容不同都进 chain', chainB.chain.some((i) => i.path.endsWith('WEXORA.md')) && chainB.chain.some((i) => i.path.endsWith('AGENTS.md')), JSON.stringify(chainB.chain.map((i) => i.path)))

  const sessionsB = mkSessions()
  const sidB = sessionsB.create({ cwd: wsB, title: '嵌套发现' }).sessionId
  sessionsB.selectModel(sidB, 'openai', 'gpt-4.1')
  await sessionsB.prompt(sidB, { content: [{ type: 'text', text: '第一轮' }] })
  await waitIdle(sessionsB, sidB)
  const firstMsgs = captured[captured.length - 1].messages.map((m) => String(m.content)).join('\n')
  check('(b) 两个文件内容均出现在下一轮提示里', firstMsgs.includes('WEXORA-MARKER-001') && firstMsgs.includes('AGENTS-MARKER-002'))
  check('(c) 初始 prompt 尚未包含 packages/app/AGENTS.md（先建文件后发现）', !firstMsgs.includes('NESTED-APP-MARKER'))

  // 先建嵌套文件，再模拟 read_file packages/app/x.ts
  fs.writeFileSync(path.join(wsB, 'packages', 'app', 'x.ts'), 'export const x = 1\n', 'utf8')
  fs.writeFileSync(path.join(wsB, 'packages', 'app', 'AGENTS.md'), '## guidance\nNESTED-APP-MARKER 子包专属指令', 'utf8')
  // 通过真实 tools.run 包装路径或 discoverInstructionsNear 触发
  sessionsB.discoverInstructionsNear(sidB, 'packages/app/x.ts')
  const eventsB = sessionsB.history(sidB, { limit: 200 }).events.map((e) => e.event)
  const instrEvent = eventsB.find((e) => e.type === 'session/instructions')
  check('(c) read_file 后出现 session/instructions 事件且包含嵌套 AGENTS.md',
    instrEvent !== undefined && Array.isArray(instrEvent.data?.files) && instrEvent.data.files.some((p) => String(p).endsWith(path.join('packages', 'app', 'AGENTS.md'))),
    JSON.stringify(instrEvent?.data))

  await sessionsB.prompt(sidB, { content: [{ type: 'text', text: '第二轮' }] })
  await waitIdle(sessionsB, sidB)
  const secondMsgs = captured[captured.length - 1].messages.map((m) => String(m.content)).join('\n')
  check('(c) 下一轮提示注入新发现的嵌套指令内容', secondMsgs.includes('NESTED-APP-MARKER'))

  // (d) ## Contract 产生 ignored 事件
  const eventsAll = sessionsB.history(sidB, { limit: 300 }).events.map((e) => e.event)
  const ignoredEvent = eventsAll.find((e) => e.type === 'session/instructions-ignored')
  check('(d) ## Contract 段产生 session/instructions-ignored 事件',
    ignoredEvent !== undefined && Array.isArray(ignoredEvent.data?.items) && ignoredEvent.data.items.some((it) => String(it.heading).toLowerCase() === 'contract'),
    JSON.stringify(ignoredEvent?.data))

  // 审计 digest 字段持久化 & instructions-changed 事件
  check('审计：SessionRecord.instructionDigest 已写入且发 session/instructions-changed',
    typeof sessionsB.records.find((r) => r.sessionId === sidB).instructionDigest === 'string' &&
    eventsAll.some((e) => e.type === 'session/instructions-changed'))
} catch (error) {
  check('执行未抛异常', false, error instanceof Error ? error.stack : String(error))
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
