import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { PlanService } from '../src/services/plans.js'
import { GoalService } from '../src/services/goals.js'
import { questionService } from '../src/services/questions.js'
import { isPlanMode, permissionOf } from '../src/services/toolPermissions.js'
import {
  activatePlanExecutionMode,
  bindPlanReviewQuestion,
  buildRevisionFeedback,
  checkPlanStepwiseToolGate,
  clearPlanExecutionMode,
  consumePlanReviewMeta,
  ensureGoalForPlan,
  formatPlanMarkdown,
  itemsFromPlanMarkdown,
  recordPlanStepCompleted,
  resetPlanStepTurn,
  shouldYieldPlanTurn,
} from '../src/services/planReviewStore.js'
import { registerPlanReviewMethods } from '../src/methods/planReview.js'
import { dispatch } from '../src/rpc/router.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-plan-rev-'))
const registeredSessions: string[] = []

const sharedPlans = new PlanService()
registerPlanReviewMethods({
  plans: sharedPlans,
  sessions: { cwdOf: () => tmpRoot },
})

// 统一用一个 PlanService 实例（方法内部按 sessionId 隔离模块级 Map，跨实例也共享）。
afterEach(() => {
  for (const sid of registeredSessions.splice(0)) {
    clearPlanExecutionMode(sid)
    questionService.cancel(sid)
  }
})

afterAll(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

function newSid(): string {
  const sid = `s-plan-${Math.random().toString(36).slice(2, 10)}`
  registeredSessions.push(sid)
  return sid
}

describe('Plan 审批卡后端（Markdown 编辑 / 批注修订 / 三种执行模式）', () => {
  it('Markdown 格式化与解析往返：提取编号 / 列表步骤，子缩进说明归并到 note，无列表时回落原条目', () => {
    const md = formatPlanMarkdown('登录重构', '先兼容再切换', [
      { content: '补充 refresh 测试', note: '覆盖并发场景' },
      { content: '替换 token 存储' },
    ])
    expect(md).toContain('# 登录重构')
    expect(md).toContain('1. 补充 refresh 测试\n   - 覆盖并发场景')
    const items = itemsFromPlanMarkdown(`${md}\n\n3. 上线灰度\n   备注：先 10% 流量`, [])
    expect(items.map((i) => i.content)).toEqual(['补充 refresh 测试', '替换 token 存储', '上线灰度'])
    expect(items[0]?.note).toBe('覆盖并发场景')
    expect(items[2]?.note).toBe('备注：先 10% 流量')
    expect(itemsFromPlanMarkdown('全是段落没有列表', [{ content: '原条目' }])[0]?.content).toBe('原条目')
  })

  it('RPC 契约：reviewContext 按 question rpcId 绑定提案；reviewSave 回写 Markdown/条目/模式并落盘 .wexora/plans/<id>.md', async () => {
    const sid = newSid()
    const plans = sharedPlans
    const started = plans.start(sid, '缓存优化', '先加命中率指标', [{ content: '加埋点' }, { content: '换 LRU' }])
    const pid = started.proposal.id
    bindPlanReviewQuestion('rpc-plan-100', pid)

    const ctx = await dispatch('plan.reviewContext', { sessionId: sid, rpcId: 'rpc-plan-100' })
    expect(ctx.ok).toBe(true)
    if (ctx.ok) {
      const value = ctx.value as { found: boolean; proposal?: { id: string }; mode?: string }
      expect(value.found).toBe(true)
      expect(value.proposal?.id).toBe(pid)
    }

    const editedMd = '# 缓存优化（修订）\n\n## 执行步骤\n\n1. 先加命中率指标看板\n2. 再灰度切 LRU\n3. 压测对比'
    const saved = await dispatch('plan.reviewSave', {
      sessionId: sid,
      proposalId: pid,
      markdown: editedMd,
      mode: 'stepwise',
      maxGoalRounds: 9,
    })
    expect(saved.ok).toBe(true)
    if (saved.ok) {
      const value = saved.value as { itemCount: number; proposal: { items: Array<{ content: string }> } }
      expect(value.itemCount).toBe(3)
      expect(value.proposal.items[1]?.content).toBe('再灰度切 LRU')
    }
    const filePath = path.join(tmpRoot, '.wexora', 'plans', `${pid}.md`)
    expect(fs.existsSync(filePath)).toBe(true)
    expect(fs.readFileSync(filePath, 'utf8').trim()).toBe(editedMd)
  })

  it('协议回执链路：批准回执（selected 含批准标签、无 custom）与修订回执（selected:[] + custom）都被 questionService 接受', async () => {
    // 1. 修订回执：selected 空数组 + custom 非空 → matchesQuestions 通过，promise 正常 resolve。
    const sidRevise = newSid()
    const ask1 = questionService.ask(sidRevise, [
      {
        id: 'plan-approval',
        question: '批准计划？',
        detail: '# P\n1. A',
        intent: { kind: 'plan-review', approve: '批准并执行' },
        options: [{ label: '批准并执行' }, { label: '拒绝' }],
      },
    ])
    const rpc1 = questionService.allPendingQuestions().filter((r) => r.sessionId === sidRevise).at(-1)!.rpcId
    const fb = buildRevisionFeedback({
      annotations: [{ line: 3, excerpt: '1. A', text: '先补测试' }],
      extraNote: '',
      markdown: '# P\n1. A',
      originalMarkdown: '# P\n1. A',
    })
    const rec1 = questionService.respond({
      rpcId: rpc1,
      result: { ok: true, value: { sessionId: sidRevise, answer: { answers: [{ id: 'plan-approval', selected: [], custom: fb }] } } },
    })
    expect(rec1.accepted).toBe(true)
    const ans1 = await ask1
    expect(ans1.answers[0]?.custom).toContain('先补测试')

    // 2. 错误反例：selected 非空 + custom 同时给 → 必须被拒（证明我们绝不能混着发）。
    const sidBad = newSid()
    const askBad = questionService.ask(sidBad, [
      { id: 'plan-approval', question: '批准？', options: [{ label: '批准并执行' }, { label: '拒绝' }] },
    ])
    const rpcBad = questionService.allPendingQuestions().filter((r) => r.sessionId === sidBad).at(-1)!.rpcId
    expect(
      questionService.respond({
        rpcId: rpcBad,
        result: { ok: true, value: { sessionId: sidBad, answer: { answers: [{ id: 'plan-approval', selected: ['批准并执行'], custom: '附言' }] } } },
      }).accepted,
    ).toBe(false)
    questionService.cancel(sidBad)
    await expect(askBad).rejects.toThrow()

    // 3. 正常批准回执。
    const sidOk = newSid()
    const ask2 = questionService.ask(sidOk, [
      { id: 'plan-approval', question: '批准？', options: [{ label: '批准并执行' }, { label: '拒绝' }] },
    ])
    const rpc2 = questionService.allPendingQuestions().filter((r) => r.sessionId === sidOk).at(-1)!.rpcId
    expect(
      questionService.respond({
        rpcId: rpc2,
        result: { ok: true, value: { sessionId: sidOk, answer: { answers: [{ id: 'plan-approval', selected: ['批准并执行'] }] } } },
      }).accepted,
    ).toBe(true)
    const ans2 = await ask2
    expect(ans2.answers[0]?.selected).toEqual(['批准并执行'])
  })

  it('逐步审阅执行硬门禁与回合语义：完成 1 步后拦写/执行工具、放行只读与 plan_update，跨回合重置，回合末不批量补完', () => {
    const sid = newSid()
    const plans = new PlanService()
    const { proposal } = plans.start(sid, '分步迁移', '', [{ content: '改 schema' }, { content: '迁数据' }])
    expect(isPlanMode(sid)).toBe(true)

    // 卡片保存 mode 后经 approve 落上 executionMode。
    plans.updateDraftMeta(sid, proposal.id, { markdown: '# 分步迁移\n1. 改 schema\n2. 迁数据' })
    consumePlanReviewMeta(proposal.id)
    const closed = plans.approve(sid, proposal.id, '批准', 'stepwise').proposal
    expect(closed.status).toBe('approved')
    expect(closed.executionMode).toBe('stepwise')
    expect(isPlanMode(sid)).toBe(false)

    activatePlanExecutionMode(sid, closed.id, 'stepwise')
    expect(shouldYieldPlanTurn(sid)).toBe(true)
    // 第 1 步执行期间未标 completed，还能继续写当前步骤的文件。
    expect(checkPlanStepwiseToolGate(sid, 'write_file')).toBeUndefined()
    // 第 1 步标 completed 后 → 后续写 / 执行工具被拦，读与 plan_update 放行。
    recordPlanStepCompleted(sid)
    expect(checkPlanStepwiseToolGate(sid, 'write_file')?.code).toBe('PLAN_STEP_PAUSE')
    expect(checkPlanStepwiseToolGate(sid, 'run_command')?.code).toBe('PLAN_STEP_PAUSE')
    expect(checkPlanStepwiseToolGate(sid, 'read_file')).toBeUndefined()
    expect(checkPlanStepwiseToolGate(sid, 'plan_update')).toBeUndefined()

    // 回合末自动补完必须跳过 stepwise。
    expect(plans.completeRemaining(sid).completed).toBe(0)
    expect(plans.get(sid, proposal.id).items.filter((i) => i.status === 'completed')).toHaveLength(0)

    // 用户确认开启新回合 → 计数清零可继续下一项。
    resetPlanStepTurn(sid)
    expect(checkPlanStepwiseToolGate(sid, 'write_file')).toBeUndefined()
    clearPlanExecutionMode(sid)
    expect(shouldYieldPlanTurn(sid)).toBe(false)

    // auto 模式仍保持旧行为：回合末补完剩余条目。
    const sidAuto = newSid()
    const p2 = plans.start(sidAuto, '自动执行', '', [{ content: 'A' }, { content: 'B' }]).proposal
    plans.approve(sidAuto, p2.id, '', 'auto')
    expect(plans.completeRemaining(sidAuto).completed).toBe(2)
  })

  it('Goal 循环模式：ensureGoalForPlan 建立 active 目标与轮次上限；再次建立会替换未完成的旧目标', () => {
    const sid = newSid()
    const goals = new GoalService()
    const r1 = ensureGoalForPlan(goals, sid, { title: '持久层迁移', summary: '换 SQLite 存储' }, 15)
    expect(r1.rounds).toBe(15)
    expect(r1.replaced).toBe(false)
    const p1 = goals.projection(sid)
    expect(p1?.goal.phase).toBe('active')
    expect(p1?.goal.maxGoalRounds).toBe(15)
    expect(p1?.goal.objective).toContain('持久层迁移')

    const r2 = ensureGoalForPlan(goals, sid, { title: '第二期目标' })
    expect(r2.replaced).toBe(true)
    expect(goals.projection(sid)?.goal.maxGoalRounds).toBe(20)
    expect(goals.projection(sid)?.goal.objective).toContain('第二期目标')
    expect(permissionOf('write_file')?.category).toBe('write')
  })
})
