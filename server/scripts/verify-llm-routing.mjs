/**
 * L-8 按任务类型分派模型验证：
 * ① 标题走 agent-model-routing.title 而非主模型（maxOutputTokens 64 / timeout 15s / purpose + 留痕事件）；
 * ② task 模型解析顺序 args.model → template.model → 路由 subagent[role] → 父会话 selection；
 * ③ 路由表为空时全部回落主模型；
 * ④ thinkingBudget 按任务档位取值。
 * 用法（先 `npm run build:server`）：node server/scripts/verify-llm-routing.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-llm-routing-'))
process.env.WEXORA_SERVER_DATA = tmp
process.env.WEXORA_INSTRUCTION_USER_FILE = path.join(tmp, 'no-user-instructions.md')

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)
const { SessionService } = await load('services/sessions.js')
const { parseModelRoute, resolveTitleRoute, resolveSubagentModel, resolveThinkingBudgetFromRouting } = await load('services/modelRouting.js')
const { createSubagentTemplate } = await load('services/subagentTemplates.js')
const { createPresetEvalRunner } = await load('services/presetEvalRunner.js')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitIdle(sessions, sessionId, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const record = sessions.list().items.find((item) => item.sessionId === sessionId)
    if (record === undefined || record.running !== true) return
    await sleep(30)
  }
  throw new Error('等待回合结束超时')
}

const executor = {
  async *chatStream() {
    yield { type: 'text-delta', index: 0, text: '正文回答' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const enhancements = {
  skillsPrompt: () => '',
  agentPreset: () => undefined,
  tools: { run: async () => ({ content: '' }) },
  toolList: () => [],
}

try {
  const titleCalls = []
  const sessions = new SessionService(executor, enhancements, undefined, undefined, undefined, async (input) => {
    titleCalls.push(input)
    return '便宜模型生成的标题'
  })

  // ① 标题走路由 title
  let routing = { title: 'deepseek/deepseek-chat' }
  const mainSel = { provider: 'openai', model: 'gpt-4o' }
  sessions.setTitleRouteProvider(() => resolveTitleRoute(routing, mainSel))
  const s1 = sessions.create({ title: '' }).sessionId
  sessions.selectModel(s1, 'openai', 'gpt-4o')
  await sessions.prompt(s1, { content: [{ type: 'text', text: '帮我写一个分布式锁的实现' }] })
  await waitIdle(sessions, s1)
  const deadline = Date.now() + 3_000
  while (titleCalls.length < 1 && Date.now() < deadline) await sleep(30)
  const call1 = titleCalls[0]
  check('① 标题命中路由模型而非主模型', call1?.provider === 'deepseek' && call1?.model === 'deepseek-chat', JSON.stringify(call1))
  check('① 标题请求带 64 输出上限 / 15s 超时 / purpose', call1?.maxOutputTokens === 64 && call1?.timeoutMs === 15_000 && call1?.purpose === 'session-title', JSON.stringify(call1))
  const events1 = (sessions.history(s1, { limit: 200 }).events ?? []).map((item) => item.event)
  const traceEvent = events1.find((event) => event.type === 'session/title-llm-request')
  check('① 落 session/title-llm-request 事件含 route 与输出上限', traceEvent?.data?.route?.model === 'deepseek-chat' && traceEvent?.data?.maxOutputTokens === 64 && typeof traceEvent?.data?.inputBytes === 'number', JSON.stringify(traceEvent?.data))

  // ③ 路由为空回落主模型
  routing = {}
  const s2 = sessions.create({ title: '' }).sessionId
  sessions.selectModel(s2, 'openai', 'gpt-4o')
  await sessions.prompt(s2, { content: [{ type: 'text', text: '第二个会话标题测试' }] })
  await waitIdle(sessions, s2)
  const deadline2 = Date.now() + 3_000
  while (titleCalls.length < 2 && Date.now() < deadline2) await sleep(30)
  check('③ 路由为空时标题回落主模型', titleCalls[1]?.provider === 'openai' && titleCalls[1]?.model === 'gpt-4o', JSON.stringify(titleCalls[1]))

  // ② task 模型解析顺序 + 模板持久化 model
  const parent = { provider: 'openai', model: 'gpt-4o' }
  const tpl = createSubagentTemplate({
    name: 'l8-explorer-tpl',
    prompt: '探索代码库',
    model: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  check('② SubagentTemplate 持久化 model 字段', tpl.model?.model === 'deepseek-chat', JSON.stringify(tpl.model))
  const routedCfg = { subagent: { explorer: 'openai/gpt-4o-mini', 'l8-explorer-tpl': 'openai/gpt-4.1-mini' } }
  const fromTemplate = resolveSubagentModel({ templateModel: tpl.model, role: 'explorer', templateName: tpl.name, config: routedCfg, parentSelection: parent })
  check('② template.model 优先于路由表与父会话', fromTemplate?.provider === 'deepseek' && fromTemplate?.model === 'deepseek-chat', JSON.stringify(fromTemplate))
  const fromArg = resolveSubagentModel({ argModel: { provider: 'anthropic', model: 'claude-haiku-4-5' }, templateModel: tpl.model, role: 'explorer', config: routedCfg, parentSelection: parent })
  check('② args.model 优先于 template.model', fromArg?.provider === 'anthropic' && fromArg?.model === 'claude-haiku-4-5', JSON.stringify(fromArg))
  const fromRole = resolveSubagentModel({ role: 'explorer', config: routedCfg, parentSelection: parent })
  check('② 无 args/template model 时命中路由 subagent[role]', fromRole?.model === 'gpt-4o-mini', JSON.stringify(fromRole))
  const fromFallback = resolveSubagentModel({ role: 'unknown-role', config: routedCfg, parentSelection: parent })
  check('③ 子智能体无匹配路由时回落父会话模型', fromFallback?.provider === 'openai' && fromFallback?.model === 'gpt-4o', JSON.stringify(fromFallback))

  // index.ts 接线静态核验：task 工具把 template.model / args.model / role 传给 resolveSubagentModel 并传 childSelection 给 runAndWait
  const indexSrc = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'index.ts'), 'utf8')
  check('② index.ts task 工具按 resolveSubagentModel 结果传 selection', indexSrc.includes('templateModel: template?.model') && indexSrc.includes('argModel: args.model') && indexSrc.includes('selection: childSelection'), '')
  check('① executor.ts 对 session-title 映射关思考与 ≤64 输出', (() => {
    const execSrc = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'llm', 'executor.ts'), 'utf8')
    return execSrc.includes("request.purpose === 'session-title'") && execSrc.includes('Math.min(request.maxOutputTokens ?? 64, 64)')
  })(), '')

  // suite.model 透传到 selectModel（presetEvalRunner）
  const selectArgs = []
  const evalRunner = createPresetEvalRunner({
    configOf: () => ({}),
    promptOf: () => '',
    executor: {
      async *chatStream(req) {
        yield { type: 'text-delta', index: 0, text: 'ok', _provider: req.provider }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    tools: { list: () => [], run: async () => ({ content: '' }) },
    selectModel: (suiteModel) => {
      selectArgs.push(suiteModel)
      return parseModelRoute(suiteModel) ?? { provider: 'openai', model: 'gpt-4o' }
    },
  })
  await evalRunner({ presetId: 'p1', case: { id: 'c1', prompt: 'hi' }, model: 'deepseek/deepseek-chat' })
  await evalRunner({ presetId: 'p1', case: { id: 'c2', prompt: 'hi' } })
  check('① eval runner 透传 suite.model 且空值走默认', selectArgs[0] === 'deepseek/deepseek-chat' && selectArgs[1] === undefined, JSON.stringify(selectArgs))

  // ④ thinkingBudget 按任务档位取值
  sessions.setThinkingBudgetRouteProvider((kind) => resolveThinkingBudgetFromRouting({ thinkingBudget: { default: 0, code: 8192, chat: 0 } }, kind, 0))
  check('④ thinkingBudget code 档取 8192、chat 档关闭', sessions.thinkingBudget('code') === 8192 && sessions.thinkingBudget('chat') === undefined, `code=${sessions.thinkingBudget('code')} chat=${sessions.thinkingBudget('chat')}`)
  sessions.setThinkingBudgetRouteProvider((kind) => resolveThinkingBudgetFromRouting({ thinkingBudget: { default: 4096, code: 8192 } }, kind, 0))
  check('④ 未配置档位回落 default 思考预算', sessions.thinkingBudget('summary') === 4096, String(sessions.thinkingBudget('summary')))
} catch (error) {
  check('执行未抛异常', false, error?.stack ?? String(error))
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
