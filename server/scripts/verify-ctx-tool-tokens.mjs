/**
 * X-6 工具 token 归因验证。
 *
 * 用法（先 `npm run build:server`）：
 *   node server/scripts/verify-ctx-tool-tokens.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ctx-tool-tokens-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')
fs.mkdirSync(process.env.WEXORA_SERVER_DATA, { recursive: true })

const fromDist = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

try {
  const [{ SessionService }, tsMod, methodsMod, routerMod, cbMod] = await Promise.all([
    fromDist('services/sessions.js'),
    fromDist('services/toolStats.js'),
    fromDist('methods/tools.js'),
    fromDist('rpc/router.js'),
    fromDist('services/contextBudget.js'),
  ])
  tsMod.resetToolStats()
  const files = [
    { name: 'small.txt', size: 10 * 1024 },
    { name: 'medium.txt', size: 50 * 1024 },
    { name: 'large.txt', size: 200 * 1024 },
  ]
  const contentByFile = {}
  for (const f of files) {
    contentByFile[f.name] = 'a'.repeat(f.size)
    fs.writeFileSync(path.join(tmp, f.name), contentByFile[f.name], 'utf8')
  }

  const toolList = [{
    name: 'read_file',
    description: '读取工作区文件',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  }]
  let callNo = 0
  const executor = {
    async *chatStream() {
      callNo += 1
      if (callNo <= 3) {
        const fname = files[callNo - 1].name
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `tc-${callNo}`, name: 'read_file', arguments: JSON.stringify({ path: fname }) } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: '完成读取' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessions = new SessionService(executor, {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    toolList: () => toolList,
    tools: {
      run: async (_sid, _name, args) => ({ content: fs.readFileSync(path.join(tmp, String(args.path)), 'utf8') }),
    },
  })
  const sid = sessions.create({ title: 'X-6 归因' }).sessionId
  sessions.selectModel(sid, 'openai', 'gpt-4.1')
  await sessions.prompt(sid, { content: [{ type: 'text', text: '依次读三个文件' }] })
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const r = sessions.records.find((x) => x.sessionId === sid)
    if (r && !r.running && callNo >= 4) break
    await new Promise((res) => setTimeout(res, 50))
  }
  await new Promise((res) => setTimeout(res, 100))

  // 走真实 RPC 注册表分发 tool.tokenUsage
  const fakeRegistry = { list: () => toolList, listWithPermissions: () => [] }
  methodsMod.registerToolMethods({ tools: fakeRegistry })
  const rpc = await routerMod.dispatch('tool.tokenUsage', { limit: 10 })
  check('tool.tokenUsage RPC 成功返回 tools 数组', rpc.ok === true && Array.isArray(rpc.value?.tools), JSON.stringify(rpc).slice(0, 200))
  const row = (rpc.value.tools ?? []).find((item) => item.name === 'read_file')
  check('read_file 统计到 3 次结果 token（totalResultTokens > 0）', row !== undefined && row.calls === 3 && row.totalResultTokens > 0, JSON.stringify(row))
  const largestExpected = cbMod.estimateTokens(contentByFile['large.txt'])
  check('maxTokens 与最大那次（200KB）同序且量级吻合', row.maxTokens === largestExpected && row.maxTokens > row.avgTokens && row.p95Tokens >= row.avgTokens, JSON.stringify({ max: row?.maxTokens, largestExpected, p95: row?.p95Tokens, avg: row?.avgTokens }))
  check('topSessions 记录到本会话 token 消耗', row.topSessions.some((s) => s.sessionId === sid && s.tokens > 0), JSON.stringify(row?.topSessions))
  check('返回字段包含 spec 要求的 avgTokens / maxTokens / totalTokens', row && typeof row.totalTokens === 'number' && typeof row.avgTokens === 'number' && typeof row.maxTokens === 'number')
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
