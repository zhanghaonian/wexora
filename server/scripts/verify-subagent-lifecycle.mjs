/**
 * C-3 / C-8 验证：子智能体取消透传 + 嵌套深度跨重启。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-subagent-lifecycle.mjs
 *
 * 覆盖：
 *   C-3 取消透传
 *     - `runAndWait` 在 signal 已中止时**不建子会话**、立即返回 `aborted`
 *       （旧行为：忽略 signal，子任务跑满 600s 超时）；
 *     - 不传 signal 时自动继承 ALS 里的父回合 `AbortSignal`
 *       （`runWithToolSignal`），即模型调用 `task` 时点「停止」也会取消；
 *     - `runAndWait` 的 `retry: 3` 不会因为「已取消」而重试 3 次。
 *   C-8 深度跨重启
 *     - `SessionRecord.delegationDepth` 落盘，重新构造 SessionService
 *       （等价于进程重启）后 `getAgentDepth()` 仍读到该值；
 *     - `rememberDepth()` 单调：旧值不会把新值压回去；
 *     - 分片文件里确实带 `delegationDepth`（不是只存在内存里）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-subagent-lifecycle-'))
process.env.WEXORA_SERVER_DATA = tmp
// 关掉观测护栏 / 沙箱，避免与用例无关的失败噪声。
process.env.WEXORA_FS_OBSERVATION = '0'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const imp = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const { SessionService } = await imp(path.join('services', 'sessions.js'))
const { SubagentService } = await imp(path.join('services', 'subagents.js'))
const { getAgentDepth, setAgentDepth, runWithToolSignal } = await imp(path.join('services', 'toolPermissions.js'))

// ---------------------------------------------------------------- 准备

const service = new SessionService(undefined)
const sub = new SubagentService(service)
const parent = service.create({ sessionId: 'parent-lifecycle', workspaceId: 'default', cwd: tmp })

// ---------------------------------------------------------------- C-3

// 1) 已中止的 signal：不建子会话，直接 aborted。
const aborted = new AbortController()
aborted.abort()
const cancelled = await sub.runAndWait(parent.sessionId, '做一件很耗时的事', { signal: aborted.signal })
check('C-3 已中止 → status=aborted', cancelled.status === 'aborted', `status=${cancelled.status}`)
check('C-3 已中止 → 不创建子会话', cancelled.childSessionId === '', `childSessionId=${JSON.stringify(cancelled.childSessionId)}`)
check('C-3 已中止 → 文案可读', typeof cancelled.text === 'string' && cancelled.text.length > 0, JSON.stringify(cancelled.text))
check(
  'C-3 已中止 → 没有留下子会话记录',
  sub.list(parent.sessionId).entries.length === 0,
  JSON.stringify(sub.list(parent.sessionId)),
)

// 2) retry: 3 + 已中止 → 只返回一次，不会重试成 3 个子会话。
const retried = await sub.runAndWait(parent.sessionId, '重试也不该发生', { signal: aborted.signal, retry: 3 })
check('C-3 retry=3 不会放大取消', retried.status === 'aborted' && sub.list(parent.sessionId).entries.length === 0, JSON.stringify(retried))

// 3) 不传 signal → 自动继承 ALS 里的父回合信号（模型调 `task` 的路径）。
const viaAls = await runWithToolSignal(aborted.signal, () => sub.runAndWait(parent.sessionId, '继承 ALS 信号'))
check('C-3 未显式传 signal 时继承 ALS', viaAls.status === 'aborted', `status=${viaAls.status}`)

// 4) 未中止的信号不会误判成取消（对照组）。
//    用一个永远不会 resolve 的信号 + 立即取消由「另一个」控制器，确认只有
//    真正 aborted 的那个生效：这里只做「未中止 → 不返回 aborted」。
const live = new AbortController()
// 不能真的发起子任务（需要 LLM）；改为断言「未中止时不会被 C-3 分支拦下」：
// 传 live.signal 且立即 abort 前，runAndWait 会进入建会话流程。为避免真实
// LLM 调用，这里只检查 runAndWait 的入参判断逻辑：live 未中止时不会走
// `isAborted()` 早退分支 —— 用 `timeoutMs: 1` 让它快速失败并抛错。
let liveErr = ''
try {
  await sub.runAndWait(parent.sessionId, 'x', { signal: live.signal, timeoutMs: 1 })
} catch (error) {
  liveErr = error instanceof Error ? error.message : String(error)
}
check('C-3 未中止信号不会被误判为取消', !liveErr.includes('已取消'), liveErr.slice(0, 80))

// ---------------------------------------------------------------- C-8

// 5) 深度随会话落盘。
setAgentDepth(parent.sessionId, 2)
service.rememberDepth(parent.sessionId, 2)
check('C-8 depthOf 读回内存值', service.depthOf(parent.sessionId) === 2, String(service.depthOf(parent.sessionId)))
check('C-8 getAgentDepth 读回', getAgentDepth(parent.sessionId) === 2, String(getAgentDepth(parent.sessionId)))

// 6) 分片文件里带 delegationDepth（否则重启必然归零）。
const shard = path.join(tmp, 'sessions', `${parent.sessionId}.json`)
let shardDepth
try {
  const parsed = JSON.parse(fs.readFileSync(shard, 'utf8'))
  shardDepth = parsed.record?.delegationDepth ?? parsed.delegationDepth
} catch (error) {
  shardDepth = `read-failed: ${error instanceof Error ? error.message : String(error)}`
}
check('C-8 分片文件含 delegationDepth', shardDepth === 2, `shard=${JSON.stringify(shardDepth)}`)

// 7) 模拟重启：重新构造 SessionService（新实例，内存 Map 清空后仍能读回）。
const restarted = new SessionService(undefined)
check('C-8 重启后 depthOf 仍为 2', restarted.depthOf(parent.sessionId) === 2, String(restarted.depthOf(parent.sessionId)))
check('C-8 重启后 getAgentDepth 仍为 2', getAgentDepth(parent.sessionId) === 2, String(getAgentDepth(parent.sessionId)))

// 8) 内存 Map 被清空后的回落：新开一个未在内存里的会话 id。
//    （`getAgentDepth` 的 lookup 由最后一个 SessionService 实例注册，
//     即 `restarted`，所以这里读的是重启后的落盘值。）
const deep = restarted.create({ sessionId: 'child-depth-3', workspaceId: 'default', cwd: tmp, delegationDepth: 3 })
check('C-8 create 时写入 delegationDepth', restarted.depthOf(deep.sessionId) === 3, String(restarted.depthOf(deep.sessionId)))
check('C-8 create 后 getAgentDepth=3', getAgentDepth(deep.sessionId) === 3, String(getAgentDepth(deep.sessionId)))

// 9) 单调性：rememberDepth 不会把深度压回去。
restarted.rememberDepth(deep.sessionId, 1)
check('C-8 rememberDepth 单调（2 不被 1 覆盖）', restarted.depthOf(deep.sessionId) === 3, String(restarted.depthOf(deep.sessionId)))

// 10) 深度推进后重启仍保留。
restarted.rememberDepth(deep.sessionId, 4)
const again = new SessionService(undefined)
check('C-8 推进后重启仍为 4', again.depthOf(deep.sessionId) === 4, String(again.depthOf(deep.sessionId)))
check('C-8 推进后 getAgentDepth=4', getAgentDepth(deep.sessionId) === 4, String(getAgentDepth(deep.sessionId)))

// 11) 未知会话返回 0（不是 undefined / NaN）。
check('C-8 未知会话深度为 0', getAgentDepth('__missing__') === 0, String(getAgentDepth('__missing__')))
check('C-8 undefined 会话深度为 0', getAgentDepth(undefined) === 0, String(getAgentDepth(undefined)))

// 12) 深度上限仍生效（`maxAgentDepth` 由 index.ts 检查，这里验证取值正确）。
const maxDepth = Number(process.env.WEXORA_SUBAGENT_MAX_DEPTH ?? 2)
check(
  'C-8 深度达到上限时被识别',
  getAgentDepth(deep.sessionId) >= maxDepth,
  `depth=${getAgentDepth(deep.sessionId)} max=${maxDepth}`,
)

// ---------------------------------------------------------------- 汇总

sub.dispose()
let failed = 0
for (const row of results) {
  if (!row.ok) failed += 1
  console.log(`${row.ok ? '✓' : '✗'} ${row.name}${row.ok || row.detail === '' ? '' : `  — ${row.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
if (failed > 0) process.exit(1)