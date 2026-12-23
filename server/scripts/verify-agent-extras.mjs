/**
 * agent 增强域（plan / approval / task / goal 投影）验证。
 *
 * 两件事：
 *   1. 形状：plan.* / task.* / goal.current 的返回值与投影帧，用框架的
 *      `muxFrameSchema` / `session/projection` 同族的 schemastery 表解一遍，
 *      确认「返回值里的对象」与「投影帧 value 里的对象」是同一形状。
 *      （这些方法不在客户端的 `UNARY_VALUE_SCHEMAS` 里，所以自己立表对照。）
 *   2. 链路：plan 提案 → approval/requested 帧 → /api/respond 回执
 *      → approval/resolved 帧 → plan/end（外加 plan/item、task/* 事件）。
 *
 * 服务层验证是自给的：把本任务的四个源文件用 esbuild 打成一个 bundle，
 * 在临时目录里跑（不碰 server/dist，也不占任何人的端口）。
 * 形状表用的是客户端那两张表的 schemastery 同构版。
 *
 *   node server/scripts/verify-agent-extras.mjs                  # 服务层
 *   node server/scripts/verify-agent-extras.mjs http://127.0.0.1:8000  # 再对已启动的后端跑一轮
 */
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as schemastery from '@deepseek-ai/schemastery'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const Schema = schemastery.default

// ------------------------------------------------------------------ 打包服务层

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-extras-'))
const BUNDLE = path.join(WORK, 'agent-extras.mjs')
// 入口写在本脚本旁边（本任务可写目录），源文件用「从入口出发的相对路径」指定：
// Windows 上盘符开头的绝对路径会让 esbuild 的 path matcher 认不出来（打成 external）。
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const SRC_ABS = path.join(ROOT, 'server', 'src')

async function build() {
  const esbuild = await import(pathToFileURL(path.join(ROOT, 'node_modules', 'esbuild', 'lib', 'main.js')).href)
  try {
    await runBuild(esbuild)
  } finally {
    // esbuild 的子进程服务会挂住事件循环；显式停掉。
    void esbuild.stop?.()
  }
  return BUNDLE
}

/** 把绝对路径转成相对入口文件（位于 HERE）的相对 specifier（统一成正斜杠）。 */
function specOf(abs) {
  const rel = path.relative(HERE, abs).split(path.sep).join('/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

async function runBuild(esbuild) {
  const entry = path.join(HERE, '.verify-agent-extras-entry.ts')
  fs.writeFileSync(
    entry,
    [
      `export { GoalService } from ${JSON.stringify(specOf(path.join(SRC_ABS, 'services', 'goals.ts')))}`,
      `export { PlanService } from ${JSON.stringify(specOf(path.join(SRC_ABS, 'services', 'plans.ts')))}`,
      `export { TaskService } from ${JSON.stringify(specOf(path.join(SRC_ABS, 'services', 'tasks.ts')))}`,
      `export { registerAgentExtrasMethods } from ${JSON.stringify(specOf(path.join(SRC_ABS, 'methods', 'agentExtras.ts')))}`,
      `export { eventBus } from ${JSON.stringify(specOf(path.join(SRC_ABS, 'services', 'events.ts')))}`,
      `export { dispatch } from ${JSON.stringify(specOf(path.join(SRC_ABS, 'rpc', 'router.ts')))}`,
    ].join('\n'),
    'utf8',
  )
  try {
    await esbuild.build({
      entryPoints: [entry],
      outfile: BUNDLE,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      logLevel: 'silent',
    })
  } finally {
    fs.rmSync(entry, { force: true })
  }
  return BUNDLE
}

await build()
const bundleUrl = pathToFileURL(BUNDLE).href
console.error('[verify] bundle url', bundleUrl)
const mod = await import(bundleUrl)
console.error('[verify] module loaded, exports:', Object.keys(mod).join(','))
const { GoalService, PlanService, TaskService, registerAgentExtrasMethods, eventBus, dispatch } = mod

const goals = new GoalService()
const plans = new PlanService()
const tasks = new TaskService()
registerAgentExtrasMethods({ goals, plans, tasks })

// 捕获 mux 帧（真客户端就是在这条流上解析 MuxFrame）。
const muxFrames = []
eventBus.subscribe('mux', (frame) => muxFrames.push(frame))

// ------------------------------------------------------------------ 形状表
// 与 client.js 的 muxFrameSchema 的 session/projection / session/event /
// approval/requested / approval/resolved 分支同构（那边是 zod，这里是 schemastery；
// 字段与必填性一一对应）。

const sessionEventSchema = Schema.object({
  type: Schema.string(),
  seq: Schema.number(),
  time: Schema.number(),
  data: Schema.any(),
  sourceEventSeqs: Schema.array(Schema.number()).required(false),
  surfaceOp: Schema.union(['append', 'replace']).required(false),
  ignorable: Schema.const(true).required(false),
})

const serverRequestSchema = Schema.object({
  type: Schema.const('server-request'),
  rpcId: Schema.string(),
  method: Schema.string(),
  payload: Schema.any(),
})

const projectionFrameSchema = Schema.object({
  type: Schema.const('session/projection'),
  sessionId: Schema.string(),
  key: Schema.string(),
  value: Schema.any(),
  seq: Schema.number(),
})

const sessionEventFrameSchema = Schema.object({
  type: Schema.const('session/event'),
  sessionId: Schema.string(),
  event: sessionEventSchema,
})

const approvalRequestedFrameSchema = Schema.object({
  type: Schema.const('approval/requested'),
  sessionId: Schema.string(),
  approvalId: Schema.string(),
  toolName: Schema.string(),
  callId: Schema.string().required(false),
  reason: Schema.string().required(false),
})

const approvalResolvedFrameSchema = Schema.object({
  type: Schema.const('approval/resolved'),
  sessionId: Schema.string(),
  approvalId: Schema.string(),
  outcome: Schema.union(['allowed-once', 'rejected', 'cancelled', 'unavailable']),
})

// 投影值形状：goal 与框架的 goal 投影同族；plan / tasks 是 Wexora 扩展单元。
const goalProjectionSchema = Schema.union([
  Schema.object({
    goal: Schema.object({
      id: Schema.string(),
      revision: Schema.number(),
      objective: Schema.string(),
      phase: Schema.union(['active', 'paused', 'blocked', 'complete']),
      blockedReason: Schema.object({ code: Schema.string(), message: Schema.string() }).required(false),
      maxGoalRounds: Schema.number(),
    }),
    roundsStarted: Schema.number(),
    createdAt: Schema.number(),
    updatedAt: Schema.number(),
  }),
  Schema.const(null),
])

const planItemSchema = Schema.object({
  id: Schema.string(),
  content: Schema.string(),
  status: Schema.union(['pending', 'in_progress', 'completed', 'blocked']),
  dependsOn: Schema.array(Schema.string()),
  note: Schema.string().required(false),
})

const planProjectionSchema = Schema.union([
  Schema.object({ proposal: Schema.any(), items: Schema.array(planItemSchema) }),
  Schema.const(null),
])

const taskItemSchema = Schema.object({
  id: Schema.string(),
  sessionId: Schema.string(),
  content: Schema.string(),
  status: Schema.union(['pending', 'in_progress', 'completed', 'blocked']),
  dependsOn: Schema.array(Schema.string()),
  note: Schema.string().required(false),
  createdAt: Schema.number(),
  updatedAt: Schema.number(),
})

const goalRefSchema = Schema.object({ id: Schema.string(), revision: Schema.number() })

// ------------------------------------------------------------------ 结果收集

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function expectOk(label, result) {
  return check(label, result?.ok === true, result?.ok ? '' : JSON.stringify(result?.error ?? result).slice(0, 160))
}

function parseWith(schema, value, label) {
  try {
    Schema.resolve(value, schema)
    check(label, true)
    return true
  } catch (error) {
    check(label, false, error instanceof Error ? error.message : String(error))
    return false
  }
}

/** 直接调注册进 router 的 handler（与 HTTP 同一条分发路径）。 */
function callLocal(method, payload) {
  return dispatch(method, payload)
}

// ------------------------------------------------------------------ 1. 形状

console.log('\n== 形状：投影帧与返回值 ==\n')

const sessionId = `verify-${Date.now().toString(36)}`

check('goal 投影初始为 null', goals.projection(sessionId) === null)
const createdGoal = goals.create(sessionId, '跑通计划审批链', 8)
const goalProjection = goals.projection(sessionId)
parseWith(goalProjectionSchema, goalProjection, 'goal 投影值符合框架 goal 投影形状')
check('goal 投影 phase=active', goalProjection.goal.phase === 'active')

const goalEvents = goals.events(sessionId)
check('goal/change 事件已落库', goalEvents.length === 1 && goalEvents[0].type === 'goal/change')
check('goal/change 事件带全量快照', goalEvents[0].data?.goal?.id === createdGoal.ref.id)

const started = plans.start(sessionId, '验证计划', '覆盖审批链', [{ content: '第一步' }])
const proposalId = started.proposal.id
parseWith(planItemSchema, started.proposal.items[0], 'plan 行形状（= 投影里的行）')
parseWith(planProjectionSchema, plans.projection(sessionId), 'plan 投影值形状')

const created = tasks.create(sessionId, '建任务')
parseWith(taskItemSchema, created.task, 'task 形状（= 投影里的行）')
check('task 投影是数组', Array.isArray(tasks.projection(sessionId)) && tasks.projection(sessionId).length === 1)

const muxPayloads = muxFrames.map((frame) => frame.payload)
const projectionFrames = muxPayloads.filter((payload) => payload?.type === 'session/projection')
const eventFrames = muxPayloads.filter((payload) => payload?.type === 'session/event')
check('已收到 session/projection 帧（goal/plan/tasks）', projectionFrames.length >= 3, `共 ${projectionFrames.length} 帧`)
check('已收到 session/event 帧（goal/change/plan/*/task/*）', eventFrames.length >= 3, `共 ${eventFrames.length} 帧`)

for (const frame of muxFrames) parseWith(serverRequestSchema, frame, `mux 帧外壳 rpcId=${frame.rpcId}`)
for (const payload of projectionFrames) {
  parseWith(projectionFrameSchema, payload, `session/projection 帧 key=${payload.key}`)
  if (payload.key === 'goal') parseWith(goalProjectionSchema, payload.value, 'goal 投影帧 value 形状')
  if (payload.key === 'plan') parseWith(planProjectionSchema, payload.value, 'plan 投影帧 value 形状')
  if (payload.key === 'tasks') parseWith(Schema.array(taskItemSchema), payload.value, 'tasks 投影帧 value 形状')
}
for (const payload of eventFrames) parseWith(sessionEventFrameSchema, payload, `session/event 帧 type=${payload.event?.type}`)

const seenEventTypes = eventFrames.map((payload) => payload.event?.type)
check('plan/start 事件存在', seenEventTypes.includes('plan/start'))
check('plan/item 事件存在', seenEventTypes.includes('plan/item'))
check('task/created 事件存在', seenEventTypes.includes('task/created'))

// 方法返回值与投影同源：goal.current / plan.current / task.list 都要过形状表。
const goalCurrent = await callLocal('goal.current', { sessionId })
expectOk('goal.current', goalCurrent)
parseWith(goalProjectionSchema, goalCurrent.value?.projection, 'goal.current 返回的投影形状')

const planCurrent = await callLocal('plan.current', { sessionId })
expectOk('plan.current', planCurrent)
parseWith(planProjectionSchema, planCurrent.value?.projection, 'plan.current 返回的投影形状')

const taskList = await callLocal('task.list', { sessionId })
expectOk('task.list', taskList)
parseWith(Schema.array(taskItemSchema), taskList.value?.tasks, 'task.list 返回的行形状')

// ------------------------------------------------------------------ 2. 审批链

console.log('\n== 链路：plan 提案 → approval/requested → /api/respond → approval/resolved → plan/end ==\n')

const before = muxFrames.length
const approval = plans.requestApproval({ sessionId, toolName: 'bash', callId: 'call-1', reason: '需要跑命令' })

const requestedFrame = muxFrames.slice(before).find((frame) => frame.method === 'approval/requested')
check('发出 approval/requested 帧', requestedFrame !== undefined)
if (requestedFrame !== undefined) {
  parseWith(approvalRequestedFrameSchema, requestedFrame.payload, 'approval/requested 帧形状（对齐 muxFrameSchema）')
  check('requested 帧带 toolName/callId/reason', requestedFrame.payload.toolName === 'bash' && requestedFrame.payload.callId === 'call-1')
  check('requested 帧 rpcId = 服务登记的 rpcId', requestedFrame.rpcId === approval.rpcId)
}

check('未决审批可查', plans.pendingApprovals(sessionId).some((row) => row.approvalId === approval.approvalId))

// P0-2：影响面随审批登记（diff / effects / target / risk），
// 且**不进** approval/requested 帧（框架帧 schema 是严格的）。
const previewApproval = plans.requestApproval({
  sessionId,
  toolName: 'edit_file',
  reason: '改一行',
  arguments: { path: 'a.ts', old_string: 'x', new_string: 'y' },
  diff: '--- before\n+++ after\n@@ -1 +1 @@\n-x\n+y',
  effects: ['edit-file'],
  target: 'a.ts',
  risk: { risk: 'low', reason: '' },
})
const previewPending = plans.pendingApprovals(sessionId).find((row) => row.approvalId === previewApproval.approvalId)
check('P0-2 审批携带 diff', previewPending?.diff === '--- before\n+++ after\n@@ -1 +1 @@\n-x\n+y', JSON.stringify(previewPending?.diff))
check('P0-2 审批携带 effects / target / risk', previewPending?.effects?.[0] === 'edit-file' && previewPending?.target === 'a.ts' && previewPending?.risk?.risk === 'low')
const previewFrame = muxFrames.slice(before).find((frame) => frame.method === 'approval/requested' && frame.payload?.approvalId === previewApproval.approvalId)
check('P0-2 影响面不进框架审批帧', previewFrame?.payload?.diff === undefined && previewFrame?.payload?.effects === undefined)
// 这条只用于验证影响面登记，撤销掉，避免影响后面「未决列表清空」的断言。
plans.cancelApproval(sessionId, previewApproval.approvalId)

const badReceipt = plans.respond({ rpcId: approval.rpcId, result: { ok: true, value: { sessionId } } })
check('缺 outcome 的回执被拒（bad-response）', badReceipt.accepted === false && badReceipt.reason === 'bad-response')

const wrongRpc = plans.respond({
  rpcId: 'not-the-frame-id',
  result: { ok: true, value: { sessionId, approvalId: approval.approvalId, outcome: 'allowed-once' } },
})
check('rpcId 不符的回执被拒（not-pending）', wrongRpc.accepted === false && wrongRpc.reason === 'not-pending')

const marked = muxFrames.length
const receipt = plans.respond({
  rpcId: approval.rpcId,
  result: { ok: true, value: { sessionId, approvalId: approval.approvalId, outcome: 'allowed-once' } },
})
check('/api/respond 回执被接受', receipt.accepted === true, JSON.stringify(receipt))

const resolvedFrame = muxFrames.slice(marked).find((frame) => frame.method === 'approval/resolved')
check('发出 approval/resolved 帧', resolvedFrame !== undefined)
if (resolvedFrame !== undefined) {
  parseWith(approvalResolvedFrameSchema, resolvedFrame.payload, 'approval/resolved 帧形状（对齐 muxFrameSchema）')
  check('resolved 帧 outcome=allowed-once', resolvedFrame.payload.outcome === 'allowed-once')
}
check('回执后未决列表清空', plans.pendingApprovals(sessionId).length === 0)

const replay = plans.respond({
  rpcId: approval.rpcId,
  result: { ok: true, value: { sessionId, approvalId: approval.approvalId, outcome: 'rejected' } },
})
check('重复回执被拒（not-pending）', replay.accepted === false && replay.reason === 'not-pending')

// 审计事件（框架 approval/asked + approval/decided）。
// 按 approvalId 过滤：P0-2 的影响面验证会额外发起一条审批，不能混进来。
const audit = plans
  .events(sessionId)
  .filter(
    (event) =>
      (event.type === 'approval/asked' || event.type === 'approval/decided') &&
      event.data?.approvalId === approval.approvalId,
  )
check('approval/asked + approval/decided 审计事件成对', audit.length === 2 && audit[0].type === 'approval/asked' && audit[1].type === 'approval/decided')

// 计划状态机：approve → plan/end(approved)。
const endMarked = muxFrames.length
const approved = plans.approve(sessionId, proposalId, '链路上的人已确认')
check('plan.approve 后 status=approved', approved.proposal.status === 'approved')
const endFrame = muxFrames.slice(endMarked).find(
  (frame) => frame.method === 'session/event' && frame.payload?.event?.type === 'plan/end',
)
check('plan/end 事件已发', endFrame !== undefined)
if (endFrame !== undefined) {
  parseWith(sessionEventFrameSchema, endFrame.payload, 'plan/end 帧形状')
  check('plan/end 带完整行清单（UI 折叠用）', Array.isArray(endFrame.payload.event.data?.items))
}

const reopen = await callLocal('plan.addItem', { sessionId, proposalId, item: { content: '再来一步' } })
check('已 approved 的提案拒绝再改（bad-request）', reopen.ok === false && reopen.error?.code === 'bad-request')

// 同提案的 plan/end 之后再 reject 也被状态机挡住。
const rejectAgain = await callLocal('plan.reject', { sessionId, proposalId, reason: 'x' })
check('非 pending 的提案拒绝 reject（bad-request）', rejectAgain.ok === false && rejectAgain.error?.code === 'bad-request')

// 任务依赖：依赖未完成不能开工。
const taskA = await callLocal('task.create', { sessionId, content: '任务 A' })
const taskB = await callLocal('task.create', { sessionId, content: '任务 B', dependsOn: [taskA.value.task.id] })
const blockedStart = await callLocal('task.setStatus', { sessionId, taskId: taskB.value.task.id, status: 'in_progress' })
check('依赖未完成时不能 in_progress（bad-request）', blockedStart.ok === false && blockedStart.error?.code === 'bad-request')
const doneA = await callLocal('task.setStatus', { sessionId, taskId: taskA.value.task.id, status: 'completed' })
const startB = await callLocal('task.setStatus', { sessionId, taskId: taskB.value.task.id, status: 'in_progress' })
check('依赖完成后可开工', doneA.ok === true && startB.ok === true)

// 自依赖 / 未知依赖都要挡。
const selfDep = await callLocal('task.create', { sessionId, content: '自依赖', dependsOn: ['nope'] })
check('未知依赖被拒（bad-request）', selfDep.ok === false && selfDep.error?.code === 'bad-request')

// 目标状态机 + block（框架的 blockedReason 形状）。
// 框架语义：同一会话同时只有一个非 complete 的目标，所以先清掉前一个。
const cleared = goals.clear(sessionId, createdGoal.ref)
check('goal.clear 清掉当前目标', cleared.cleared === true && goals.projection(sessionId) === null)
const goalForState = goals.create(sessionId, '状态机用例').ref

// revision 过期：拿 create 时的 ref 去 resume（中间 pause 过一次，revision 已变）。
const pausedRef = goals.pause(sessionId, goalForState).ref
let stale
try {
  stale = { ok: true, value: goals.resume(sessionId, goalForState) }
} catch (error) {
  stale = { ok: false, error: { code: error.code } }
}
check('revision 过期被拒（bad-request）', stale.ok === false && stale.error?.code === 'bad-request')
const resumed = goals.resume(sessionId, pausedRef)
parseWith(goalRefSchema, resumed.ref, 'goal.resume 返回 {ref} 形状')
check('resume 后 phase=active', goals.projection(sessionId)?.goal?.phase === 'active')
// 框架：active 且已 armed 时再 resume 是非法迁移。
let again
let againCode
try { again = { ok: true, value: goals.resume(sessionId, resumed.ref) } } catch (error) { again = { ok: false }; againCode = error.code }
check('active 态重复 resume 被拒（bad-request）', again.ok === false && againCode === 'bad-request')

// blocked：先 pause 再 block，blockedReason 落投影。
const pausedAgain = goals.pause(sessionId, resumed.ref).ref
const blocked = goals.block(sessionId, pausedAgain, { code: 'needs-input', message: '需要人类决策' })
const blockedProjection = goals.projection(sessionId)
parseWith(goalProjectionSchema, blockedProjection, 'blocked 态投影仍符合形状')
check('blockedReason 落投影', blockedProjection?.goal?.blockedReason?.code === 'needs-input')
// 框架的 resumable = active | paused | blocked，所以 blocked 可以 resume。
const resumedBlocked = goals.resume(sessionId, blocked.ref)
check('blocked 态可 resume 回 active', goals.projection(sessionId)?.goal?.phase === 'active')
check('resume 清掉 blockedReason', goals.projection(sessionId)?.goal?.blockedReason === undefined)
// complete 之后不能 resume（resumable 只含 active/paused/blocked）。
const completedRef = goals.complete(sessionId, goals.pause(sessionId, resumedBlocked.ref).ref).ref
check('complete 后投影 phase=complete', goals.projection(sessionId)?.goal?.phase === 'complete')
let afterComplete
let afterCompleteError
try { afterComplete = { ok: true, value: goals.resume(sessionId, completedRef) } } catch (error) { afterComplete = { ok: false }; afterCompleteError = error.code }
check('complete 态不能 resume（bad-request）', afterComplete.ok === false && afterCompleteError === 'bad-request')
// complete 之后同会话可以再 create（框架：只有 complete 的当前目标可被替换）。
const replaced = goals.create(sessionId, '替换完成态的目标')
check('complete 后可再 create', goals.projection(sessionId)?.goal?.id === replaced.ref.id)

// ------------------------------------------------------------------ 3. 端到端（可选）

const httpBase = process.argv.find((arg) => arg.startsWith('http'))
if (httpBase !== undefined) {
  console.log(`\n== 端到端：对已启动的后端 ${httpBase} ==\n`)
  let seq = 0
  async function call(method, payload) {
    seq += 1
    const response = await fetch(`${httpBase}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
    })
    return (await response.json()).result
  }

  const createdHttp = await call('session.create', {})
  expectOk('session.create', createdHttp)
  const sid = createdHttp.ok ? createdHttp.value.sessionId : `verify-http-${Date.now().toString(36)}`

  expectOk('goal.create', await call('goal.create', { sessionId: sid, objective: 'HTTP 端到端' }))
  const planHttp = await call('plan.start', { sessionId: sid, title: 'HTTP 计划', summary: 's' })
  expectOk('plan.start', planHttp)
  const pid = planHttp.ok ? planHttp.value.proposal.id : ''
  expectOk('plan.approve', await call('plan.approve', { sessionId: sid, proposalId: pid }))
  expectOk('task.create', await call('task.create', { sessionId: sid, content: 'HTTP 任务' }))
  expectOk('task.list', await call('task.list', { sessionId: sid }))

  const approvalHttp = await call('approval.request', { sessionId: sid, toolName: 'bash', callId: 'c-1', reason: 'r' })
  expectOk('approval.request', approvalHttp)
  if (approvalHttp.ok) {
    const approvalId = approvalHttp.value.approval.approvalId
    const rpcId = approvalHttp.value.approval.rpcId
    const response = await fetch(`${httpBase}/api/respond`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-response',
        rpcId,
        result: { ok: true, value: { sessionId: sid, approvalId, outcome: 'allowed-once' } },
      }),
    })
    const receiptHttp = await response.json()
    check('HTTP /api/respond 回执被接受', receiptHttp.accepted === true, JSON.stringify(receiptHttp))
    const pending = await call('approval.pending', { sessionId: sid })
    check('回执后 HTTP 未决列表为空', pending.ok === true && pending.value.approvals.length === 0)
  }

  const badHttp = await fetch(`${httpBase}/api/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-response', rpcId: 'x', result: { ok: true, value: {} } }),
  })
  const badReceiptHttp = await badHttp.json()
  check(
    'HTTP 坏回执被拒（bad-response）',
    badReceiptHttp.accepted === false && badReceiptHttp.reason === 'bad-response',
    JSON.stringify(badReceiptHttp),
  )
} else {
  // 没给 baseUrl：自己起一个真 HTTP 后端（临时端口 + 临时数据目录），
  // 把 /api/respond 那条链路也跑一遍 —— 传输层的回执落地是这条链的必经一环。
  console.log('\n== 端到端：起临时后端（真实 /api/respond 链路） ==\n')
  const http = await runTemporaryServer()
  if (http === null) {
    check('临时后端就绪', false, '启动失败')
  } else {
    const { base, call } = http
    const sid = `verify-http-${Date.now().toString(36)}`
    try {
      const planHttp = await call('plan.start', { sessionId: sid, title: 'HTTP 计划', summary: 's', items: [{ content: '一步' }] })
      expectOk('plan.start', planHttp)
      const pid = planHttp.ok ? planHttp.value.proposal.id : ''
      expectOk('task.create', await call('task.create', { sessionId: sid, content: 'HTTP 任务' }))
      const approvalHttp = await call('approval.request', { sessionId: sid, toolName: 'bash', callId: 'c-1', reason: 'r' })
      expectOk('approval.request', approvalHttp)
      if (approvalHttp.ok) {
        const approvalId = approvalHttp.value.approval.approvalId
        const rpcId = approvalHttp.value.approval.rpcId
        const response = await fetch(`${base}/api/respond`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-response',
            rpcId,
            result: { ok: true, value: { sessionId: sid, approvalId, outcome: 'allowed-once' } },
          }),
        })
        const receiptHttp = await response.json()
        check('HTTP /api/respond 回执被接受', receiptHttp.accepted === true, JSON.stringify(receiptHttp))
        const pending = await call('approval.pending', { sessionId: sid })
        check('回执后 HTTP 未决列表为空', pending.ok === true && pending.value.approvals.length === 0)
        expectOk('plan.approve → plan/end', await call('plan.approve', { sessionId: sid, proposalId: pid, reason: '已确认' }))
      }
      const badHttp = await fetch(`${base}/api/respond`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-response', rpcId: 'x', result: { ok: true, value: {} } }),
      })
      const badReceiptHttp = await badHttp.json()
      check(
        'HTTP 坏回执被拒（bad-response）',
        badReceiptHttp.accepted === false && badReceiptHttp.reason === 'bad-response',
        JSON.stringify(badReceiptHttp),
      )
    } finally {
      await http.stop()
    }
  }
}

// ------------------------------------------------------------------ 临时后端

/**
 * 起一个只注册 agentExtras 的最小后端（真实 server.ts + /api/respond）。
 * 临时端口、临时数据目录，不碰任何人的 8000。
 */
async function runTemporaryServer() {
  const { spawn } = await import('node:child_process')
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-extras-data-'))
  const port = 18000 + Math.floor(Math.random() * 1000)
  const base = `http://127.0.0.1:${port}`
  const entry = path.join(HERE, '.verify-http-entry.ts')
  const rel = (abs) => path.relative(HERE, abs).split(path.sep).join('/')
  fs.writeFileSync(
    entry,
    [
      `import { createServer } from ${JSON.stringify(rel(path.join(ROOT, 'server', 'src', 'server.ts')))}`,
      `import { GoalService } from ${JSON.stringify(rel(path.join(ROOT, 'server', 'src', 'services', 'goals.ts')))}`,
      `import { PlanService } from ${JSON.stringify(rel(path.join(ROOT, 'server', 'src', 'services', 'plans.ts')))}`,
      `import { TaskService } from ${JSON.stringify(rel(path.join(ROOT, 'server', 'src', 'services', 'tasks.ts')))}`,
      `import { registerAgentExtrasMethods } from ${JSON.stringify(rel(path.join(ROOT, 'server', 'src', 'methods', 'agentExtras.ts')))}`,
      '',
      `const goals = new GoalService()`,
      `const plans = new PlanService()`,
      `const tasks = new TaskService()`,
      `registerAgentExtrasMethods({ goals, plans, tasks })`,
      `const server = createServer({ host: '127.0.0.1', port: ${port}, responses: { respond: (m) => plans.respond(m) } })`,
      `server.listen(${port}, '127.0.0.1', () => console.log('READY'))`,
      `process.on('SIGTERM', () => server.close(() => process.exit(0)))`,
    ].join('\n'),
    'utf8',
  )
  try {
    const esbuildMod = await import(pathToFileURL(path.join(ROOT, 'node_modules', 'esbuild', 'lib', 'main.js')).href)
    const bundle = path.join(WORK, 'http-backend.mjs')
    await esbuildMod.build({
      entryPoints: [entry],
      outfile: bundle,
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      logLevel: 'silent',
      external: ['node:*'],
    })
    const child = spawn(process.execPath, [bundle], {
      cwd: path.join(ROOT, 'server'),
      env: { ...process.env, WEXORA_SERVER_DATA: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let ready = false
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('READY')) ready = true
    })
    child.stderr.on('data', (chunk) => console.error('[临时后端]', String(chunk).trim()))
    const deadline = Date.now() + 15000
    while (!ready && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
    if (!ready) throw new Error('临时后端未就绪')
    let seq = 0
    return {
      base,
      call: async (method, payload) => {
        seq += 1
        const response = await fetch(`${base}/api/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
        })
        return (await response.json()).result
      },
      stop: async () => {
        child.kill('SIGTERM')
        await new Promise((r) => setTimeout(r, 300))
        fs.rmSync(dataDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    console.error('临时后端失败：', error instanceof Error ? error.message : String(error))
    return null
  } finally {
    fs.rmSync(entry, { force: true })
  }
}

// ------------------------------------------------------------------ 汇总

fs.rmSync(WORK, { recursive: true, force: true })

const failed = results.filter((row) => !row.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
if (failed.length > 0) {
  console.log('\n失败明细：')
  for (const row of failed) console.log(`  - ${row.name}  ${row.detail}`)
  process.exitCode = 1
}
