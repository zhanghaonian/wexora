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
    webhook: {},
    prompt: '处理 webhook',
  }).automation
  assert.ok(created.webhook.token.length > 0)

  const run = await automations.triggerWebhook(created.webhook.token, '{"action":"opened"}')
  assert.equal(run.status, 'done')
  await assert.rejects(() => automations.triggerWebhook('wrong-token', '{}'), /webhook token not found/)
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

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：automation 轮询定时器会保持事件循环，不退出会让脚本在汇总后仍挂住。
process.exit(failures.length > 0 ? 1 : 0)
