/**
 * P2 产品化能力验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p2.mjs
 *
 * 覆盖：
 *   - P2-1 计划确认闸门（DAG / 阶段 / 人工检查点）；
 *   - P2-2 提示词库（版本 / 发布 / 回滚 / diff）；
 *   - P2-3 记忆中心（统计 / 合并 / 拆分 / 提升 / 审计）；
 *   - P2-4 Agent Studio（发布 / 回滚 / 导出 / 导入）；
 *   - P2-5 调用链火焰图（traceTree）；
 *   - P2-6 技能三方合并；
 *   - P2-7 任务中心（游标分页 / CAS 取消）；
 *   - P2-8 错误显示单一真源；
 *   - P2-9 慢回合诊断（turnTiming）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p2-'))
process.env.WEXORA_SERVER_DATA = tmp

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- P2-1 计划
try {
  const { PlanService } = await load('services/plans.js')
  const plans = new PlanService()
  const proposal = plans.start('s-plan', '发布计划', '', [
    { content: '准备素材', phase: '准备', priority: 1 },
    { content: '人工确认', phase: '准备', nodeType: 'human-checkpoint', metadata: { prompt: '确认文案？' } },
    { content: '执行发布', phase: '发布', dependsOn: [] },
  ])
  const items = proposal.proposal.items
  plans.updateItem('s-plan', proposal.proposal.id, items[2].id, { dependsOn: [items[1].id] })
  const dag = plans.dag('s-plan')
  check('P2-1 DAG 节点数', dag.nodes.length === 3, String(dag.nodes.length))
  check('P2-1 DAG 依赖边', dag.edges.length === 1 && dag.edges[0].to === items[2].id, JSON.stringify(dag.edges))
  check('P2-1 阶段归组', dag.phases.join(',') === '准备,发布', JSON.stringify(dag.phases))
  plans.updateItem('s-plan', proposal.proposal.id, items[1].id, { status: 'blocked' })
  const checkpoint = plans.checkpoint('s-plan')
  check('P2-1 人工检查点', checkpoint?.itemId === items[1].id, JSON.stringify(checkpoint))
  const answered = plans.answerCheckpoint('s-plan', items[1].id, '确认')
  check('P2-1 检查点回答后完成', answered.item.status === 'completed', JSON.stringify(answered))
} catch (error) {
  check('P2-1 计划确认闸门', false, String(error))
}

// ---------------------------------------------------------------- P2-2 提示词库
try {
  const { PromptLibrary } = await load('services/promptLibrary.js')
  const library = new PromptLibrary()
  const pack = library.create({ name: '默认提示词', layers: { system: 'v1' } })
  const updated = library.update(pack.id, { system: 'v2' }, '改写')
  check('P2-2 编辑生成新版本', updated.currentVersion === 2, String(updated.currentVersion))
  const published = library.publish(pack.id)
  check('P2-2 发布状态', published.status === 'published', published.status)
  const rolled = library.rollback(pack.id, 1)
  check('P2-2 回滚生成新版本', rolled.currentVersion === 3, String(rolled.currentVersion))
  const diff = library.diff(pack.id, 1, 2)
  check('P2-2 diff 有增删', diff.lines.some((line) => line.kind === 'add') && diff.lines.some((line) => line.kind === 'remove'), JSON.stringify(diff.lines))
} catch (error) {
  check('P2-2 提示词库', false, String(error))
}

// ---------------------------------------------------------------- P2-3 记忆中心
try {
  const { MemoryService } = await load('services/memory.js')
  const memory = new MemoryService()
  const a = memory.remember({ text: '用户偏好中文回复', tags: ['preference'] })
  const b = memory.remember({ text: '用户偏好简洁回答', tags: ['preference'] })
  const stats = memory.stats()
  check('P2-3 统计总量', stats.total >= 2, String(stats.total))
  const merged = memory.merge([a.id, b.id], '用户偏好中文、简洁的回复')
  check('P2-3 合并保留一条', memory.list('global').total === 1, String(memory.list('global').total))
  check('P2-3 合并累加命中', merged.hit_count === a.hit_count + b.hit_count, String(merged.hit_count))
  const split = memory.split(merged.id, ['偏好中文', '偏好简洁'])
  check('P2-3 拆分两条', split.length === 2, String(split.length))
  const promoted = memory.promote(split[0].id, 'workspace', 'ws-1')
  check('P2-3 提升到工作区', promoted.scope === 'workspace' && promoted.scopeId === 'ws-1', JSON.stringify(promoted))
  const audit = memory.audit(20)
  check('P2-3 审计有记录', audit.entries.length >= 4, String(audit.entries.length))
} catch (error) {
  check('P2-3 记忆中心', false, String(error))
}

// ---------------------------------------------------------------- P2-4 Agent Studio
try {
  const { AgentPresetService } = await load('services/agent-presets.js')
  const presets = new AgentPresetService()
  const created = presets.copy('default', 'studio-test', 'Studio 测试')
  const published = presets.publish(created.agentPreset)
  check('P2-4 发布版本 1', published.version === 1, String(published.version))
  const exported = presets.exportPreset(created.agentPreset)
  check('P2-4 导出 DSL', exported.dsl.includes('studio-test'), exported.dsl.slice(0, 80))
  const imported = presets.importPreset(exported.dsl)
  check('P2-4 导入生成新 id', imported.agentPreset !== created.agentPreset, imported.agentPreset)
  const rolled = presets.rollback(created.agentPreset, 1)
  check('P2-4 回滚递增版本', rolled.version === 2, String(rolled.version))
} catch (error) {
  check('P2-4 Agent Studio', false, String(error))
}

// ---------------------------------------------------------------- P2-6 技能合并
try {
  const { threeWayMerge } = await load('services/skills.js')
  const merged = threeWayMerge('a\nb\nc', 'a\nB\nc', 'a\nb\nC')
  check('P2-6 无冲突合并', merged.conflicts === 0 && merged.text === 'a\nB\nC', JSON.stringify(merged))
  const conflict = threeWayMerge('a\nb\nc', 'a\nX\nc', 'a\nY\nc')
  check('P2-6 冲突标记', conflict.conflicts === 1 && conflict.text.includes('<<<<<<<'), JSON.stringify(conflict))
} catch (error) {
  check('P2-6 技能三方合并', false, String(error))
}

// ---------------------------------------------------------------- P2-7 任务中心
try {
  const { TaskCenter } = await load('services/taskCenter.js')
  const center = new TaskCenter()
  const first = center.upsert({ id: 't1', kind: 'turn', refId: 's1', sessionId: 's1', title: '任务一', status: 'running' })
  center.upsert({ id: 't2', kind: 'workflow', refId: 'w1', title: '任务二', status: 'completed' })
  const page = center.list({ limit: 1 })
  check('P2-7 游标分页', page.items.length === 1 && page.nextCursor !== undefined, JSON.stringify(page))
  const conflict = center.cancel(first.id, first.revision + 1)
  check('P2-7 CAS 拒绝过期取消', conflict.cancelled === false && conflict.reason === 'revision-conflict', JSON.stringify(conflict))
  const cancelled = center.cancel(first.id, first.revision)
  check('P2-7 正确 revision 可取消', cancelled.cancelled === true, JSON.stringify(cancelled))
} catch (error) {
  check('P2-7 任务中心', false, String(error))
}

// ---------------------------------------------------------------- P2-8 错误口径
try {
  const { describeError, listErrorKinds } = await load('services/errorKinds.js')
  const known = describeError('session-busy')
  check('P2-8 已知错误有 owner/action', known.owner === 'user' && known.action.length > 0, JSON.stringify(known))
  const unknown = describeError('some-new-code')
  check('P2-8 未知错误回落', unknown.title === '操作失败', JSON.stringify(unknown))
  check('P2-8 错误表非空', listErrorKinds().length > 10, String(listErrorKinds().length))
} catch (error) {
  check('P2-8 错误单一真源', false, String(error))
}

// ---------------------------------------------------------------- P2-5 / P2-9 会话级
const executor = {
  async *chatStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '完成' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '完成' } }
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
  },
  () => ({ provider: 'openai', model: 'gpt-4o' }),
)
const session = service.create({ title: 'p2', workspaceId: 'default' })
const sessionId = session.sessionId
service.selectModel(sessionId, 'openai', 'gpt-4o')
await service.prompt(sessionId, { content: [{ type: 'text', text: '测试回合' }] })
for (let i = 0; i < 200; i += 1) {
  if (service.stateOf(sessionId) !== 'running') break
  await new Promise((resolve) => setTimeout(resolve, 25))
}

try {
  const tree = service.traceTree(sessionId)
  check('P2-5 火焰图有回合', tree.turns.length >= 1, String(tree.turns.length))
  check('P2-5 火焰图有步骤', tree.turns[0]?.steps.length >= 1, JSON.stringify(tree.turns[0]?.steps.length))
  check('P2-5 步骤有耗时', typeof tree.turns[0]?.steps[0]?.durationMs === 'number', JSON.stringify(tree.turns[0]?.steps[0]))
} catch (error) {
  check('P2-5 调用链火焰图', false, String(error))
}

try {
  const timing = service.turnTimingOf(sessionId)
  check('P2-9 分段耗时已落库', timing !== undefined && timing.totalMs >= 0, JSON.stringify(timing))
  check('P2-9 模型耗时为非负', timing !== undefined && timing.modelMs >= 0, JSON.stringify(timing))
} catch (error) {
  check('P2-9 慢回合诊断', false, String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
