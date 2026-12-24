/**
 * P1 智能体主循环验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p1.mjs
 *
 * 覆盖：
 *   - P1-1 上下文预算：token 估算 / 分项 / 三档；
 *   - P1-2 手动压缩：摘要落库 + llmMessages 清空 + 检查点；
 *   - P1-3 上下文清理：按轮次移出 / 放回 / 撤销，且真的不进下一次请求；
 *   - P1-4 目标 Token 预算（goals 域）；
 *   - P1-5 消息排队（sessionQueue 域）；
 *   - P1-6 stopped 终态（plan 未完成）；
 *   - P1-7 提示词分层（槽位 + 信任）；
 *   - P1-8 子智能体能力交集；
 *   - P1-9 首问预算收缩。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p1-'))
process.env.WEXORA_SERVER_DATA = tmp

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- P1-1 估算
try {
  const { estimateTokens, estimateMessages, buildContextUsage, contextLevel } = await load('services/contextBudget.js')
  check('P1-1 中文按 1 token/字', estimateTokens('你好世界') === 4, String(estimateTokens('你好世界')))
  check('P1-1 英文按 4 字符/token', estimateTokens('abcdefgh') === 2, String(estimateTokens('abcdefgh')))
  const usage = buildContextUsage({
    system: 'sys',
    history: [{ role: 'user', content: 'hello' }],
    userText: 'world',
    tools: [{ name: 't', description: 'd', inputSchema: { type: 'object' } }],
    model: 'gpt-4o',
    window: 128_000,
  })
  check('P1-1 分项含四类', usage.breakdown.length === 4, JSON.stringify(usage.breakdown))
  check('P1-1 压缩线 80%', usage.compactAt === 102_400, String(usage.compactAt))
  check('P1-1 正常档', contextLevel(usage) === 'normal', contextLevel(usage))
  check('P1-1 将满档', contextLevel({ ...usage, usedTokens: 110_000 }) === 'critical')
  check('P1-1 偏长档', contextLevel({ ...usage, usedTokens: 70_000 }) === 'warn')
} catch (error) {
  check('P1-1 上下文预算', false, String(error))
}

// ---------------------------------------------------------------- 会话级测试
const captured = []
const executor = {
  async *chatStream(request) {
    captured.push(request)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const { SessionService } = await load('services/sessions.js')
const service = new SessionService(
  executor,
  {
    skillsPrompt: () => '',
    agentPreset: () => undefined,
    toolList: () => [],
    tools: { run: async () => ({ content: '' }) },
    summarize: async (_sessionId, messages) => `摘要(${messages.length} 条)`,
  },
  () => ({ provider: 'openai', model: 'gpt-4o' }),
)

const session = service.create({ title: 'p1', workspaceId: 'default' })
const sessionId = session.sessionId
service.selectModel(sessionId, 'openai', 'gpt-4o')

async function waitIdle() {
  for (let i = 0; i < 200; i += 1) {
    if (service.stateOf(sessionId) !== 'running') return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('session did not become idle')
}

try {
  await service.prompt(sessionId, { content: [{ type: 'text', text: '第一轮' }] })
  await waitIdle()
  const usage = service.contextUsage(sessionId)
  check('P1-1 会话上下文用量已落库', usage !== undefined && usage.usedTokens > 0, JSON.stringify(usage))
  check('P1-1 用量含模型窗口', usage?.window === 128_000, String(usage?.window))

  // P1-2 手动压缩
  const compacted = await service.compact(sessionId)
  check('P1-2 压缩返回摘要', compacted.summary.includes('摘要'), JSON.stringify(compacted))
  check('P1-2 压缩清空历史', compacted.before > 0 && compacted.after === 0, JSON.stringify(compacted))
  check('P1-2 压缩有检查点', service.history(sessionId).events.some(({ event }) => event.type === 'session/compact'))

  // P1-3 上下文清理
  await service.prompt(sessionId, { content: [{ type: 'text', text: '第二轮' }] })
  await waitIdle()
  await service.prompt(sessionId, { content: [{ type: 'text', text: '第三轮' }] })
  await waitIdle()
  const excluded = service.contextExclude(sessionId, [1, 2])
  check('P1-3 移出两轮', excluded.excluded.length === 2, JSON.stringify(excluded))
  captured.length = 0
  await service.prompt(sessionId, { content: [{ type: 'text', text: '第四轮' }] })
  await waitIdle()
  const lastRequest = captured[captured.length - 1]
  const turns = (lastRequest?.messages ?? []).map((message) => message.turn)
  check('P1-3 被移出的轮次不进请求', !turns.includes(1) && !turns.includes(2), JSON.stringify(turns))
  const undone = service.contextUndo(sessionId)
  check('P1-3 撤销恢复', undone.restored === true && undone.excluded.length === 0, JSON.stringify(undone))
  const included = service.contextInclude(sessionId, [1])
  check('P1-3 单条放回', included.excluded.length === 0, JSON.stringify(included))
} catch (error) {
  check('P1-2/3 会话级', false, String(error))
}

// ---------------------------------------------------------------- P1-4 目标预算
try {
  const { GoalService } = await load('services/goals.js')
  const goals = new GoalService()
  const created = goals.create('s-goal', '把这件事做完', 10)
  const budgeted = goals.setBudget('s-goal', created.ref, 100_000)
  check('P1-4 目标预算可设置', budgeted.goal.tokenBudget === 100_000, JSON.stringify(budgeted))
  const spent = goals.addTokens('s-goal', created.ref, 60_000)
  check('P1-4 已用 token 累加', spent.goal.tokensUsed === 60_000, JSON.stringify(spent))
  const limited = goals.addTokens('s-goal', created.ref, 50_000)
  check('P1-4 超预算转 budget-limited', limited.goal.phase === 'budget-limited', JSON.stringify(limited))
} catch (error) {
  check('P1-4 目标预算', false, String(error))
}

// ---------------------------------------------------------------- P1-5 队列
try {
  const { SessionQueue } = await load('services/sessionQueue.js')
  const queue = new SessionQueue(path.join(tmp, 'queue.json'))
  const first = queue.enqueue({ sessionId: 's-q', requestId: 'r1', content: 'a' })
  const second = queue.enqueue({ sessionId: 's-q', requestId: 'r2', content: 'b' })
  check('P1-5 入队返回序号', first.position === 1 && second.position === 2, JSON.stringify([first, second]))
  const listed = queue.list('s-q')
  check('P1-5 队列按顺序', listed.items.map((item) => item.requestId).join(',') === 'r1,r2', JSON.stringify(listed))
  queue.reorder('s-q', [second.item.id, first.item.id])
  check('P1-5 重排生效', queue.list('s-q').items[0]?.requestId === 'r2')
  const removed = queue.remove('s-q', first.item.id)
  check('P1-5 撤回生效', removed && queue.list('s-q').items.length === 1)
  const reloaded = new SessionQueue(path.join(tmp, 'queue.json'))
  check('P1-5 刷新后队列仍在', reloaded.list('s-q').items.length === 1)
} catch (error) {
  check('P1-5 消息排队', false, String(error))
}

// ---------------------------------------------------------------- P1-6 stopped
try {
  const { PlanService } = await load('services/plans.js')
  const plans = new PlanService()
  const proposal = plans.start('s-stop', '计划', '', [{ content: '第一步' }, { content: '第二步' }])
  const first = proposal.proposal.items[0]
  plans.updateItem('s-stop', proposal.proposal.id, first.id, { status: 'completed' })
  plans.approve('s-stop', proposal.proposal.id)
  const stopped = plans.markStopped('s-stop')
  check('P1-6 stopped 保留未完成项', stopped.openSteps === 1 && stopped.done === 1, JSON.stringify(stopped))
  check('P1-6 stopped 给出焦点步骤', typeof stopped.focusStep === 'string' && stopped.focusStep.length > 0, JSON.stringify(stopped))
} catch (error) {
  check('P1-6 stopped 终态', false, String(error))
}

// ---------------------------------------------------------------- P1-7 提示词分层
try {
  const { buildSystemPrompt, parsePromptFile } = await load('services/promptLayers.js')
  const parsed = parsePromptFile('## Guidance\n项目规则\n## Hook\n每次先跑测试')
  check('P1-7 槽位解析', parsed.guidance === '项目规则' && parsed.hook === '每次先跑测试', JSON.stringify(parsed))
  const system = buildSystemPrompt({
    preset: '预设',
    skills: '技能',
    memory: '记忆',
    bot: '',
    env: '环境',
    project: { guidance: '项目规则', hook: '每次先跑测试' },
    projectChannel: 'user',
    sessionNote: '会话备注',
  })
  check('P1-7 项目 guidance 默认不进 system', !system.includes('项目规则'), system)
  check('P1-7 预设 / 技能 / 记忆进 system', system.includes('预设') && system.includes('技能') && system.includes('记忆'), system)
  const developer = buildSystemPrompt({
    preset: '预设',
    skills: '',
    memory: '',
    bot: '',
    env: '',
    project: { guidance: '项目规则', hook: '' },
    projectChannel: 'developer',
    sessionNote: '',
  })
  check('P1-7 显式信任后进 system', developer.includes('项目规则'), developer)
} catch (error) {
  check('P1-7 提示词分层', false, String(error))
}

// ---------------------------------------------------------------- P1-8 子智能体
try {
  const { intersectCapabilities } = await load('services/subagentCaps.js')
  const child = intersectCapabilities(
    { tools: ['read_file', 'write_file'], writeScope: ['a'] },
    { tools: ['read_file'], writeScope: ['a', 'b'] },
  )
  check('P1-8 工具取交集', child.tools?.length === 1 && child.tools[0] === 'read_file', JSON.stringify(child))
  // 不设子智能体轮次上限：任务要能一直跑到完成（用户明确要求不要步骤上限）。
  check('P1-8 不设轮次上限', child.maxTurns === undefined, String(child.maxTurns))
  check('P1-8 写范围取严', child.writeScope?.length === 1, JSON.stringify(child.writeScope))
} catch (error) {
  check('P1-8 子智能体能力交集', false, String(error))
}

// ---------------------------------------------------------------- P1-9 首问预算
try {
  const { shrinkForFirstTurn } = await load('services/promptBudget.js')
  const shrunk = shrinkForFirstTurn({ skills: '技能A\n技能B\n技能C', toolNames: ['a', 'b', 'c', 'd', 'e'], limit: 2 })
  check('P1-9 首问技能收缩', shrunk.skills.split('\n').length <= 2, shrunk.skills)
  check('P1-9 首问工具收缩', shrunk.toolNames.length <= 2, JSON.stringify(shrunk.toolNames))
} catch (error) {
  check('P1-9 首问预算', false, String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
