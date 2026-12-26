/**
 * X-8 子智能体上下文按角色裁剪验证。
 *
 * 用法（先 `npm run build:server`）：
 *   node server/scripts/verify-ctx-subagent-trim.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ctx-sub-trim-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')
process.env.WEXORA_INSTRUCTION_USER_FILE = path.join(tmp, 'none-AGENTS.md')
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
  const { SessionService } = await fromDist('services/sessions.js')
  const callsByTag = new Map()
  const executor = {
    async *chatStream(req) {
      const text = req.messages.map((m) => String(m.content)).join('\n')
      const tag = text.includes('TAG-CHILD-REVIEWER') ? 'child' : text.includes('TAG-PARENT') ? 'parent' : 'other'
      if (!callsByTag.has(tag)) callsByTag.set(tag, [])
      callsByTag.get(tag).push(req)
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const bigSkillLines = Array.from({ length: 20 }, (_, i) => `- skill_${i}：这是一段比较长的技能说明文字，用于模拟完整技能目录在子智能体里占用大量 system token 的情形，建议子智能体只看精简目录。`).join('\n')
  const tools = [
    { name: 'read_file', description: '读取文件。' + '详细参数与边界说明文字。'.repeat(40), inputSchema: { type: 'object', properties: { path: { type: 'string', description: '很长的路径描述'.repeat(30) }, start_line: { type: 'number' }, max_lines: { type: 'number' } }, required: ['path'] } },
    { name: 'list_dir', description: '列出目录。' + '说明。'.repeat(60), inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'glob', description: '文件匹配。' + '说明。'.repeat(60), inputSchema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
    { name: 'search_text', description: '文本搜索。' + '说明。'.repeat(60), inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  ]
  let memOptsSeen = []
  const sessions = new SessionService(executor, {
    skillsPrompt: () => `# 技能目录\n${bigSkillLines}`,
    memoryPrompt: (_sid, _text, _ws, opts) => {
      memOptsSeen.push(opts)
      return opts?.globalOnly ? '# 相关记忆\n- 全局偏好一行' : `# 相关记忆\n${'- 工作区私有记忆详情条目，内容较多。\n'.repeat(60)}`
    },
    botPrompt: () => 'BOT-SOUL-SECRET-MARKER 这是只有父会话 bot 才能看到的身份设定',
    agentPreset: () => '# 通用预设\n保持输出清晰、给出可验证结论。',
    tools: { run: async () => ({ content: 'ok' }) },
    toolList: () => tools,
  })
  // 让 system 部分主导以便观察占比（避免工具 schema 稀释分母，工具裁剪在 (b) 单独断言）
  const parentSid = sessions.create({ title: '父会话' }).sessionId
  sessions.selectModel(parentSid, 'openai', 'gpt-4.1')
  await sessions.prompt(parentSid, { content: [{ type: 'text', text: 'TAG-PARENT 请审查代码' }] })
  await waitIdle(sessions, parentSid)

  const childSid = sessions.create({ title: 'reviewer 子会话' }).sessionId
  sessions.selectModel(childSid, 'openai', 'gpt-4.1')
  sessions.setSubagentCaps(childSid, {
    tools: ['read_file', 'list_dir', 'glob', 'search_text'],
    role: 'reviewer',
    mode: 'continuable',
  })
  await sessions.prompt(childSid, { content: [{ type: 'text', text: 'TAG-CHILD-REVIEWER 请审查这个改动' }] })
  await waitIdle(sessions, childSid)
  // 双方各再跑一轮（消除 P1-9 首轮技能收缩的非对称影响），比较第 2 轮稳态 contextUsage。
  await sessions.prompt(parentSid, { content: [{ type: 'text', text: 'TAG-PARENT 第二轮继续审查' }] })
  await waitIdle(sessions, parentSid)
  await sessions.prompt(childSid, { content: [{ type: 'text', text: 'TAG-CHILD-REVIEWER 第二轮继续审查' }] })
  await waitIdle(sessions, childSid)

  const pUsage = sessions.contextUsage(parentSid)
  const cUsage = sessions.contextUsage(childSid)
  const sysItem = (u) => u.breakdown.find((b) => b.kind === 'system')?.tokens ?? 0
  const pSys = sysItem(pUsage)
  const cSys = sysItem(cUsage)
  const dropRatio = pSys > 0 ? (pSys - cSys) / pSys : 0
  check('(a) 子会话 contextUsage.breakdown 的 system 项比父会话小 ≥40%', dropRatio >= 0.4, `parent=${pSys} child=${cSys} drop=${(dropRatio * 100).toFixed(1)}%`)
  check('X-9 分项：contextUsage.breakdown 含 memory 独立分项', pUsage.breakdown.some((b) => b.kind === 'memory') && cUsage.breakdown.some((b) => b.kind === 'memory'))
  check('子智能体 memoryPrompt 传 budgetTokens=300 且 globalOnly=true', memOptsSeen.some((o) => o?.budgetTokens === 300 && o?.globalOnly === true), JSON.stringify(memOptsSeen))

  const childReq = callsByTag.get('child')?.at(-1)
  const childTools = childReq?.tools ?? []
  check('(b) 子会话工具 schema 紧凑且每项 JSON.stringify(inputSchema).length <= 500',
    childTools.length === 4 && childTools.every((t) => JSON.stringify(t.inputSchema).length <= 500 && t.description.length <= 120),
    JSON.stringify(childTools.map((t) => JSON.stringify(t.inputSchema).length)))
  const parentReq = callsByTag.get('parent')?.at(-1)
  check('父会话默认保持 full 工具描述（未裁剪）', (parentReq?.tools?.[0]?.description?.length ?? 0) > 200)
  const childAllText = childReq.messages.map((m) => String(m.content)).join('\n')
  check('(c) 子会话不注入 botPrompt', !childAllText.includes('BOT-SOUL-SECRET-MARKER'))
  check('子会话精简技能目录 ≤5 条技能行', childAllText.split('skill_').length - 1 <= 5)
  check('SessionRecord 持久化 subagentRole / subagentMode',
    sessions.records.find((r) => r.sessionId === childSid).subagentRole === 'reviewer' &&
    sessions.records.find((r) => r.sessionId === childSid).subagentMode === 'continuable')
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
