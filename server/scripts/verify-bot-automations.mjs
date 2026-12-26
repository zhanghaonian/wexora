/**
 * bot 自动化（P2）后端验证。
 *
 * 覆盖：cron / interval / daily / weekly / rrule 的 nextRunAt、表达式错误禁用、
 * runNow + run history、webhook token / HMAC 签名、事件触发、错过补偿、重启恢复、RPC。
 *
 * 用法：node server/scripts/verify-bot-automations.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-bot-automations-verify-'))
const DATA_DIR = path.join(TMP_ROOT, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })
process.env.WEXORA_SERVER_DATA = DATA_DIR

const loadModule = (name) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', name)))

let passed = 0
const failures = []
const test = (name, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`PASS  ${name}`)
    })
    .catch((error) => {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      console.log(`FAIL  ${name}  — ${error instanceof Error ? error.message : String(error)}`)
    })

const sessions = []
const reports = []
let paused = false
const hooks = {
  createSession(input) {
    const sessionId = `auto-s-${sessions.length + 1}`
    sessions.push({ sessionId, ...input })
    return { sessionId }
  },
  async prompt() {},
  isRunning() {
    return false
  },
  finalText() {
    return '自动化完成'
  },
  homeChat(botId) {
    return `home-${botId}`
  },
  workspacePath() {
    return undefined
  },
  secret(ref) {
    return ref === 'BOT_WEBHOOK_SECRET' ? 'top-secret' : undefined
  },
  isBotPaused() {
    return paused
  },
  report(target, text, chatId) {
    reports.push({ target, text, chatId })
  },
}

const { BotAutomationService, nextRunAt } = await loadModule('services/botAutomations.js')
const { registerBotAutomationMethods } = await loadModule('methods/botAutomations.js')
const { dispatch } = await loadModule('rpc/router.js')

const automations = new BotAutomationService(hooks)
registerBotAutomationMethods({ automations })

const BOT = 'bot-verify'

// ---------------------------------------------------------------- 时间表达式

await test('nextRunAt：interval / daily / weekdays / weekly / cron / rrule', () => {
  const now = Date.now()
  const interval = nextRunAt({ kind: 'interval', expr: '30m' }, now)
  assert.equal(interval, now + 30 * 60_000)

  const daily = nextRunAt({ kind: 'daily', expr: '09:00' }, now)
  assert.ok(daily > now)
  assert.equal(new Date(daily).getHours(), 9)

  const weekdays = nextRunAt({ kind: 'weekdays', expr: '09:00' }, now)
  assert.ok(weekdays > now)
  assert.notEqual(new Date(weekdays).getDay(), 0)
  assert.notEqual(new Date(weekdays).getDay(), 6)

  const weekly = nextRunAt({ kind: 'weekly', expr: 'MO 09:00' }, now)
  assert.ok(weekly > now)
  assert.equal(new Date(weekly).getDay(), 1)

  const cron = nextRunAt({ kind: 'cron', expr: '0 9 * * 1-5' }, now)
  assert.ok(cron > now)
  assert.equal(new Date(cron).getHours(), 9)
  assert.ok(new Date(cron).getDay() >= 1 && new Date(cron).getDay() <= 5)

  const rrule = nextRunAt({ kind: 'rrule', expr: 'FREQ=WEEKLY;BYDAY=MO,WE,FR' }, now)
  assert.ok(rrule > now)
  assert.ok([1, 3, 5].includes(new Date(rrule).getDay()))

  assert.equal(nextRunAt({ kind: 'cron', expr: 'bad' }, now), undefined)
  assert.equal(nextRunAt({ kind: 'interval', expr: 'nope' }, now), undefined)
})

// ---------------------------------------------------------------- CRUD / 错误

await test('create：cron nextRunAt + runNow + history', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Morning digest',
    kind: 'schedule',
    schedule: { kind: 'cron', expr: '0 9 * * 1-5' },
    prompt: '汇总昨天的 PR',
  }).automation
  assert.ok(created.nextRunAt > Date.now())
  assert.equal(created.enabled, true)

  const run = await automations.runNow(created.id)
  assert.equal(run.status, 'done')
  assert.equal(run.result, '自动化完成')
  assert.ok(run.sessionId.startsWith('auto-s-'))
  const history = automations.history(created.id)
  assert.ok(history.runs.length >= 2, 'running + done 两条记录')
  assert.equal(history.runs[history.runs.length - 1].status, 'done')
})

await test('create：表达式错误时禁用并记录 error', () => {
  const bad = automations.create({
    botId: BOT,
    name: 'Bad cron',
    kind: 'schedule',
    schedule: { kind: 'cron', expr: 'not a cron' },
    prompt: 'x',
  }).automation
  assert.equal(bad.enabled, false)
  assert.match(bad.error, /无法解析/)
})

await test('create：schedule 缺少 schedule 时禁用并记录 error', () => {
  const bad = automations.create({
    botId: BOT,
    name: 'No schedule',
    kind: 'schedule',
    prompt: 'x',
  }).automation
  assert.equal(bad.enabled, false)
  assert.match(bad.error, /缺少 schedule/)
})

await test('pause / resume / update / remove', () => {
  const created = automations.create({
    botId: BOT,
    name: 'Pause me',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: 'x',
  }).automation
  const paused = automations.pause(created.id).automation
  assert.equal(paused.enabled, false)
  const resumed = automations.resume(created.id).automation
  assert.equal(resumed.enabled, true)
  const updated = automations.update(created.id, { name: 'Renamed' }).automation
  assert.equal(updated.name, 'Renamed')
  automations.remove(created.id)
  let error
  try {
    automations.get(created.id)
  } catch (reason) {
    error = reason
  }
  assert.equal(error?.code, 'automation-not-found')
})

// ---------------------------------------------------------------- webhook

await test('webhook：token 触发 + 错误 token 拒绝', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Webhook',
    kind: 'webhook',
    webhook: { signingSecretRef: 'BOT_WEBHOOK_SECRET' },
    prompt: '处理 webhook',
  }).automation
  assert.ok(created.webhook.token.length > 0)

  const body = '{"action":"opened"}'
  const signature = `sha256=${crypto.createHmac('sha256', 'top-secret').update(body).digest('hex')}`
  // B-1：有密钥但未带签名也必须拒绝（不再退化成「只靠 URL token」）
  await assert.rejects(() => automations.triggerWebhook(created.webhook.token, body), /invalid webhook signature/)
  const run = await automations.triggerWebhook(created.webhook.token, body, signature)
  assert.equal(run.status, 'done')
  await assert.rejects(() => automations.triggerWebhook('wrong-token', '{}'), /webhook token not found/)
})

await test('B-1 webhook：未配置 signingSecretRef 时入站 fail-closed，且新建 webhook 自动签发密钥', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Auto signed webhook',
    kind: 'webhook',
    webhook: {},
    prompt: '自动签名',
  }).automation
  assert.ok(created.webhook.signingSecretRef, '新建 webhook 必须自动补上 signingSecretRef')
  // 模拟 legacy 记录：直接把 signingSecretRef 抹掉 → 无论是否带签名都拒绝
  const record = automations.records.find((item) => item.id === created.id)
  record.webhook.signingSecretRef = undefined
  await assert.rejects(
    () => automations.triggerWebhook(created.webhook.token, '{}', 'sha256=whatever'),
    /invalid webhook signature/,
  )
  await assert.rejects(() => automations.triggerWebhook(created.webhook.token, '{}'), /invalid webhook signature/)
})

await test('webhook：HMAC 签名校验', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Signed webhook',
    kind: 'webhook',
    webhook: { signingSecretRef: 'BOT_WEBHOOK_SECRET' },
    prompt: '处理签名 webhook',
  }).automation
  const body = '{"hello":"world"}'
  const signature = `sha256=${crypto.createHmac('sha256', 'top-secret').update(body).digest('hex')}`
  const run = await automations.triggerWebhook(created.webhook.token, body, signature)
  assert.equal(run.status, 'done')
  await assert.rejects(
    () => automations.triggerWebhook(created.webhook.token, body, 'sha256=deadbeef'),
    /invalid webhook signature/,
  )
})

// ---------------------------------------------------------------- event

await test('event：source + filter 匹配才触发', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'GitHub opened',
    kind: 'event',
    event: { source: 'github', filter: { action: 'opened' } },
    prompt: '处理新 PR',
  }).automation
  const matched = await automations.triggerEvent('github', { action: 'opened', number: 1 })
  assert.equal(matched.length, 1)
  const skipped = await automations.triggerEvent('github', { action: 'closed', number: 1 })
  assert.equal(skipped.length, 0)
  const other = await automations.triggerEvent('slack', { action: 'opened' })
  assert.equal(other.length, 0)
  assert.equal(created.kind, 'event')
})

// ---------------------------------------------------------------- 错过补偿

await test('reportTo：结果回报到连接器', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Report to connector',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: 'x',
    reportTo: { kind: 'connector', id: 'conn-report' },
    chatId: 'chat-report',
  }).automation
  const run = await automations.runNow(created.id)
  assert.equal(run.status, 'done')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].target.id, 'conn-report')
  assert.equal(reports[0].chatId, 'chat-report')
  assert.equal(reports[0].text, '自动化完成')
})

await test('bot 暂停：自动化不跑', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Paused bot',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: 'x',
  }).automation
  paused = true
  let error
  try {
    await automations.runNow(created.id)
  } catch (reason) {
    error = reason
  }
  assert.equal(error?.code, 'bot-paused')
  paused = false
  const run = await automations.runNow(created.id)
  assert.equal(run.status, 'done')
})

await test('catch-up：24h 内错过的 schedule 补跑一次', async () => {
  const created = automations.create({
    botId: BOT,
    name: 'Catch up',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: '补跑',
  }).automation
  created.nextRunAt = Date.now() - 10 * 60_000
  const before = sessions.length
  automations.start()
  await new Promise((resolve) => setTimeout(resolve, 600))
  automations.stop()
  assert.ok(sessions.length > before, '应补跑一次')
})

// ---------------------------------------------------------------- 重启恢复

await test('重启：automations 恢复', () => {
  const reloaded = new BotAutomationService(hooks)
  const list = reloaded.list(BOT).automations
  assert.ok(list.length >= 3)
  assert.ok(list.some((item) => item.name === 'Morning digest'))
})

// ---------------------------------------------------------------- RPC

await test('RPC：bot.automation.* 注册与返回形状', async () => {
  const list = await dispatch('bot.automation.list', { botId: BOT })
  assert.equal(list.ok, true)
  assert.ok(Array.isArray(list.value.automations))

  const created = await dispatch('bot.automation.create', {
    botId: BOT,
    name: 'RPC automation',
    kind: 'schedule',
    schedule: { kind: 'daily', expr: '08:30' },
    prompt: 'RPC prompt',
  })
  assert.equal(created.ok, true)
  const id = created.value.automation.id

  const got = await dispatch('bot.automation.get', { automationId: id })
  assert.equal(got.ok, true)
  assert.equal(got.value.automation.name, 'RPC automation')

  const run = await dispatch('bot.automation.runNow', { automationId: id })
  assert.equal(run.ok, true)
  assert.equal(run.value.run.status, 'done')

  const history = await dispatch('bot.automation.history', { automationId: id })
  assert.equal(history.ok, true)
  assert.ok(history.value.runs.length >= 2)

  const missing = await dispatch('bot.automation.get', { automationId: 'nope' })
  assert.equal(missing.ok, false)
})


// ---------------------------------------------------------------- A-2 / A-3 / A-4 P1 增补

await test('A-2：reload 保留补跑窗口、孤儿 running 回收、幂等键与 tick 退避', async () => {
  const prevDir = process.env.WEXORA_SERVER_DATA
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-a2-auto-'))
  process.env.WEXORA_SERVER_DATA = dir
  try {
    const madeSessions = []
    let a2Paused = false
    const a2Hooks = {
      createSession(input) {
        const sessionId = 'a2-s-' + (madeSessions.length + 1)
        madeSessions.push({ sessionId, ...input })
        return { sessionId }
      },
      async prompt() {},
      isRunning: () => false,
      finalText: () => 'a2 ok',
      homeChat: () => 'home',
      workspacePath: () => undefined,
      isBotPaused: () => a2Paused,
    }
    const svc = new BotAutomationService(a2Hooks)
    const auto = svc.create({
      botId: 'b-a2',
      name: 'reload-catchup',
      kind: 'schedule',
      schedule: { kind: 'interval', expr: '1h' },
      prompt: 'reload catchup',
      enabled: true,
    }).automation
    auto.nextRunAt = Date.now() - 10 * 60_000
    svc.persist()

    const beforeReload = madeSessions.length
    svc.reload()
    const deadline = Date.now() + 4_000
    while ((madeSessions.length <= beforeReload || !(svc.get(auto.id).nextRunAt > Date.now())) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    svc.stop()
    assert.equal(madeSessions.length, beforeReload + 1, 'reload() 后过期项应补跑一次，不能被 recompute 吞掉')
    assert.ok(svc.get(auto.id).nextRunAt > Date.now(), '补跑完成后 nextRunAt 推进到未来')

    // 孤儿 running 记录写入 JSONL 后重启（新实例 load）
    const runsFile = path.join(dir, 'bot-automation-runs', auto.id + '.jsonl')
    fs.appendFileSync(runsFile, JSON.stringify({
      id: 'orphan-run-1', automationId: auto.id, botId: 'b-a2', status: 'running', startedAt: Date.now() - 3_600_000,
    }) + '\n', 'utf8')
    const svc2 = new BotAutomationService(a2Hooks)
    const hist = svc2.history(auto.id, 100).runs
    const orphan = hist.find((r) => r.id === 'orphan-run-1')
    assert.equal(orphan?.status, 'cancelled')
    assert.equal(orphan?.error, 'interrupted by restart')

    // 同一 scheduledSlot 重复触发（含跨实例重启）返回同一 run id 且不新建会话
    const slot = 1_700_000_000_000
    const sBeforeIdem = madeSessions.length
    const r1 = await svc2.run(svc2.get(auto.id), 'schedule', undefined, { scheduledSlot: slot })
    const r2 = await svc2.run(svc2.get(auto.id), 'schedule', undefined, { scheduledSlot: slot })
    const svc3 = new BotAutomationService(a2Hooks)
    const r3 = await svc3.run(svc3.get(auto.id), 'schedule', undefined, { scheduledSlot: slot })
    assert.equal(r1.id, r2.id)
    assert.equal(r2.id, r3.id, '重启后命中幂等键仍返回原 run id')
    assert.equal(madeSessions.length, sBeforeIdem + 1, '幂等命中不应产生第二次会话')
    const keysFile = path.join(dir, 'bot-automation-runs', auto.id + '.keys.json')
    assert.ok(fs.existsSync(keysFile), '幂等键文件应落盘')
    assert.ok(fs.readFileSync(keysFile, 'utf8').includes(auto.id + ':' + slot))

    // tick 遇 bot-paused 退避到 now+30s 左右
    const tAuto = svc3.get(auto.id)
    tAuto.nextRunAt = Date.now() - 5_000
    a2Paused = true
    svc3.tick()
    await new Promise((r) => setTimeout(r, 60))
    a2Paused = false
    assert.ok(tAuto.nextRunAt > Date.now() + 20_000, 'bot-paused 后 nextRunAt 应退避约 30s：' + tAuto.nextRunAt)
  } finally {
    process.env.WEXORA_SERVER_DATA = prevDir
  }
})

await test('A-2：补跑并发上限 3，超过 24h 窗口记 missed-window', async () => {
  const prevDir = process.env.WEXORA_SERVER_DATA
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-a2-conc-'))
  process.env.WEXORA_SERVER_DATA = dir
  try {
    let active = 0
    let maxActive = 0
    const titles = []
    const concHooks = {
      createSession(input) {
        titles.push(input.title)
        return { sessionId: 'cs-' + titles.length }
      },
      async prompt() {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 120))
        active -= 1
      },
      isRunning: () => false,
      finalText: () => 'ok',
      homeChat: () => 'home',
      workspacePath: () => undefined,
    }
    const svc = new BotAutomationService(concHooks)
    for (let i = 0; i < 7; i += 1) {
      const a = svc.create({
        botId: 'b-conc', name: 'conc-' + i, kind: 'schedule',
        schedule: { kind: 'interval', expr: '1h' }, prompt: 'p', enabled: true,
      }).automation
      a.nextRunAt = Date.now() - (5 + i) * 60_000
    }
    const stale = svc.create({
      botId: 'b-conc', name: 'stale-missed', kind: 'schedule',
      schedule: { kind: 'interval', expr: '1h' }, prompt: 'p', enabled: true,
    }).automation
    stale.nextRunAt = Date.now() - 25 * 3_600_000
    svc.persist()
    svc.start()
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const doneCount = svc.list('b-conc').automations.filter((a) => (a.lastRunAt ?? 0) > 0).length
      if (doneCount >= 6) break
      await new Promise((r) => setTimeout(r, 50))
    }
    svc.stop()
    assert.ok(maxActive <= 3, '补跑并发不得超过 3，实测 maxActive=' + maxActive)
    assert.ok(maxActive >= 2, '补跑应有并行（不是完全串行）')
    const staleRuns = svc.history(stale.id, 20).runs
    assert.ok(staleRuns.some((r) => r.status === 'cancelled' && r.error === 'missed-window'), JSON.stringify(staleRuns))
    assert.ok(!titles.includes('stale-missed'), '超窗项不应补跑会话')
  } finally {
    process.env.WEXORA_SERVER_DATA = prevDir
  }
})

await test('A-3 / A-4：filter 缺失字段提示、结构化事件命中、时区换算、chatId 复用与 reportTo', async () => {
  const prevDir = process.env.WEXORA_SERVER_DATA
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-a34-auto-'))
  process.env.WEXORA_SERVER_DATA = dir
  try {
    const a34Sessions = []
    const a34Reports = []
    const svc = new BotAutomationService({
      createSession(input) {
        const sessionId = 'a34-s-' + (a34Sessions.length + 1)
        a34Sessions.push({ sessionId, ...input })
        return { sessionId }
      },
      hasSession: (id) => id === 'shared-chat-1',
      async prompt() {},
      isRunning: () => false,
      finalText: () => 'result-text',
      homeChat: () => 'home',
      workspacePath: () => undefined,
      report: (target, text, chatId) => a34Reports.push({ target, text, chatId }),
    })

    // A-3 filter 字段在载荷中不存在 → automation.error 提示；载荷带 event 后命中并清错
    const ev = svc.create({
      botId: 'b34', name: 'gh-pr-event', kind: 'event',
      event: { source: 'github', filter: { event: 'pull_request.opened' } },
      prompt: 'review PR', enabled: true,
    }).automation
    const missRuns = await svc.triggerEvent('github', { text: 'New PR #1', chatId: '1' })
    assert.equal(missRuns.length, 0)
    assert.ok((svc.get(ev.id).error ?? '').includes('filter 字段在载荷中不存在'), svc.get(ev.id).error)
    const hitRuns = await svc.triggerEvent('github', { event: 'pull_request.opened', number: 1 })
    assert.equal(hitRuns.length, 1)
    assert.equal(hitRuns[0].status, 'done')
    assert.equal(svc.get(ev.id).error, undefined)

    // A-4 timeZone: Asia/Shanghai daily 09:00
    // 2026-01-10 10:00 CST = 02:00 UTC → 下一次是 2026-01-11 09:00 CST = 01:00 UTC
    const from1 = Date.UTC(2026, 0, 10, 2, 0, 0)
    assert.equal(nextRunAt({ kind: 'daily', expr: '09:00', timeZone: 'Asia/Shanghai' }, from1), Date.UTC(2026, 0, 11, 1, 0, 0))
    // 2026-01-10 00:30 CST = 2026-01-09 16:30 UTC → 当天 09:00 CST
    const from2 = Date.UTC(2026, 0, 9, 16, 30, 0)
    assert.equal(nextRunAt({ kind: 'daily', expr: '09:00', timeZone: 'Asia/Shanghai' }, from2), Date.UTC(2026, 0, 10, 1, 0, 0))
    assert.equal(nextRunAt({ kind: 'daily', expr: '09:00', timeZone: 'No/Such_Zone' }, from1), undefined)

    // RPC 层拒绝非法时区
    const badRpc = await dispatch('bot.automation.create', {
      botId: 'b34', name: 'bad-tz', kind: 'schedule',
      schedule: { kind: 'daily', expr: '09:00', timeZone: 'Mars/Olympus' }, prompt: 'x',
    })
    assert.equal(badRpc.ok, false, '非法 timeZone 必须被 RPC 拒绝')

    // chatId 复用同一会话
    const shared = svc.create({
      botId: 'b34', name: 'reuse-chat', kind: 'schedule',
      schedule: { kind: 'interval', expr: '1h' }, prompt: 'x', chatId: 'shared-chat-1',
    }).automation
    const sBeforeReuse = a34Sessions.length
    const rr1 = await svc.runNow(shared.id)
    const rr2 = await svc.runNow(shared.id)
    assert.equal(rr1.sessionId, 'shared-chat-1')
    assert.equal(rr2.sessionId, 'shared-chat-1')
    assert.equal(a34Sessions.length, sBeforeReuse, '复用 chatId 不应新建会话')

    // reportTo connector 触发 hooks.report
    const repAuto = svc.create({
      botId: 'b34', name: 'report-conn', kind: 'schedule',
      schedule: { kind: 'interval', expr: '1h' }, prompt: 'x',
      reportTo: { kind: 'connector', id: 'conn-a4' },
    }).automation
    const beforeReports = a34Reports.length
    await svc.runNow(repAuto.id)
    assert.equal(a34Reports.length, beforeReports + 1)
    assert.equal(a34Reports[a34Reports.length - 1].target.kind, 'connector')
    assert.equal(a34Reports[a34Reports.length - 1].target.id, 'conn-a4')
  } finally {
    process.env.WEXORA_SERVER_DATA = prevDir
  }
})

// ---------------------------------------------------------------- A-7 严格 cron 与 A-8 会话治理

await test('A-7：0 9 * * 8 在两条路径均抛「周字段超出范围」，6 种 schedule 走统一 cron.ts', async () => {
  const { nextRunAtChecked, validateCronExpr } = await loadModule('services/botAutomations.js')
  const { parseCron } = await loadModule('services/cron.js')
  assert.throws(() => parseCron('0 9 * * 8'), /周字段超出范围/)
  assert.throws(() => nextRunAtChecked({ kind: 'cron', expr: '0 9 * * 8' }, Date.now()), /周字段超出范围/)
  assert.throws(() => validateCronExpr('0 9 * * 8'), /周字段超出范围/)
  // nextRunAt 兼容签名仍对非法表达式返回 undefined
  assert.equal(nextRunAt({ kind: 'cron', expr: '0 9 * * 8' }, Date.now()), undefined)
})

await test('A-8：连续 50 次 run 后自动化会话裁剪到上限，isRunning 1000 会话 < 1ms', async () => {
  const prevDir = process.env.WEXORA_SERVER_DATA
  const dirA8 = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-a8-cap-'))
  process.env.WEXORA_SERVER_DATA = dirA8
  try {
    const { SessionService } = await loadModule('services/sessions.js')
    const { BotAutomationService: AutoSvc, MAX_AUTOMATION_SESSIONS_PER_BOT: CAP } = await loadModule('services/botAutomations.js')
    const ss = new SessionService(
      {
        async *chatStream() {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: 'A8 ok' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'A8 ok' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      {
        toolList: () => [],
        agentPreset: () => undefined,
        skillsPrompt: () => '',
        memoryPrompt: () => '',
        botPrompt: () => '',
        routeSelection: ({ primary }) => primary,
        tools: { run: async () => ({ content: 'ok', isError: false }) },
      },
    )
    const svcA8 = new AutoSvc({
      createSession: (input) => ss.create({ botId: input.botId, botChatKind: 'automation', title: input.title }),
      prompt: async (sessionId, text) => { await ss.prompt(sessionId, { mode: 'queue', content: [{ type: 'text', text }] }) },
      isRunning: (sessionId) => ss.isRunning(sessionId),
      finalText: (sessionId) => ss.finalText(sessionId) ?? '',
      homeChat: (botId) => 'home-' + botId,
      workspacePath: () => undefined,
      pruneAutomationSessions: (botId, keep) => { ss.pruneAutomationSessions(botId, keep) },
    })
    const { automation } = svcA8.create({
      botId: 'bot-a8-cap',
      name: 'a8-cap',
      kind: 'schedule',
      schedule: { kind: 'interval', expr: '1h' },
      prompt: 'ping',
    })
    for (let i = 0; i < 50; i += 1) {
      await svcA8.runNow(automation.id)
    }
    const autoSessions = ss.list().items.filter((s) => s.botId === 'bot-a8-cap' && s.botChatKind === 'automation')
    assert.ok(CAP > 0 && autoSessions.length <= CAP && autoSessions.length >= CAP - 1, 'count=' + autoSessions.length + ' cap=' + CAP)

    // isRunning O(1)：1000 个会话下连续调用 5000 次，单次均耗 << 1ms
    for (let i = 0; i < 1000; i += 1) ss.create({ title: 'perf-s-' + i })
    ss.isRunning('missing-warmup')
    const t0 = performance.now()
    for (let i = 0; i < 5000; i += 1) {
      ss.isRunning('missing-' + (i % 1000))
      ss.isRunning('bot-a8-cap')
    }
    const avgMs = (performance.now() - t0) / 10000
    assert.ok(avgMs < 1, 'avg isRunning ms=' + avgMs.toFixed(4))
  } finally {
    process.env.WEXORA_SERVER_DATA = prevDir
    try { fs.rmSync(dirA8, { recursive: true, force: true }) } catch {}
  }
})

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：automation 轮询定时器会保持事件循环，不退出会让脚本在汇总后仍挂住。
process.exit(failures.length > 0 ? 1 : 0)
