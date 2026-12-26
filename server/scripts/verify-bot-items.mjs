/**
 * bot 工作项（P1）后端验证。
 *
 * 覆盖：创建 / 列表 / 状态机 / 乐观并发 / Needs you / Waiting / Snooze /
 * 评论 / 链接 / 改派 / 事件流 / 重启恢复 / RPC。
 *
 * 用法：node server/scripts/verify-bot-items.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-bot-items-verify-'))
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

const wakes = []
const answers = []
const hooks = {
  wake(sessionId, text) {
    wakes.push({ sessionId, text })
  },
  homeChat(botId) {
    return `home-${botId}`
  },
  onAnswer(item, answer) {
    answers.push({ itemUid: item.uid, answer })
  },
}

const { BotItemService } = await loadModule('services/botItems.js')
const { registerBotItemMethods } = await loadModule('methods/botItems.js')
const { dispatch } = await loadModule('rpc/router.js')

const items = new BotItemService(hooks)
registerBotItemMethods({ botItems: items })

const BOT = 'bot-verify'
const CHAT = 's-verify'

// ---------------------------------------------------------------- 创建 / 列表

let first

await test('create：planned + 事件 made + 编号自增', () => {
  first = items.create({
    botId: BOT,
    chatId: CHAT,
    title: '修 CI',
    description: '修一下 CI',
    doneMeans: 'CI 变绿',
    actor: { kind: 'bot', botId: BOT, chatId: CHAT },
  }).item
  assert.equal(first.status, 'planned')
  assert.equal(first.number, 1)
  assert.equal(first.assignee.kind, 'owner')
  const events = items.eventsFor(first.uid)
  assert.equal(events[0].kind, 'made')
  assert.equal(events[0].actor.kind, 'bot')

  const second = items.create({ botId: BOT, chatId: CHAT, title: '写文档' }).item
  assert.equal(second.number, 2)
})

await test('list：按最后活动倒序 + 分页', () => {
  const page = items.list(BOT, { limit: 1 })
  assert.equal(page.items.length, 1)
  assert.equal(page.hasMore, true)
  const next = items.list(BOT, { limit: 1, cursor: 1 })
  assert.equal(next.items.length, 1)
  assert.equal(next.hasMore, false)
  assert.notEqual(next.items[0].uid, page.items[0].uid)
})

await test('create：空标题被拒绝', () => {
  assert.throws(() => items.create({ botId: BOT, chatId: CHAT, title: '  ' }), /title is required/)
})

// ---------------------------------------------------------------- 状态机

await test('status：合法转换 + 非法转换拒绝', () => {
  const working = items.status(first.uid, 'working').item
  assert.equal(working.status, 'working')
  assert.throws(() => items.status(first.uid, 'planned'), /invalid item status transition/)
})

await test('status：waiting 写 waitEvent，离开时写 wait_ended', () => {
  const waiting = items.status(first.uid, 'waiting', { waitReason: '等 CI' }).item
  assert.equal(waiting.status, 'waiting')
  assert.equal(typeof waiting.waitEvent, 'number')
  const back = items.status(first.uid, 'working').item
  assert.equal(back.status, 'working')
  const kinds = items.eventsFor(first.uid).map((event) => event.kind)
  assert.ok(kinds.includes('wait_ended'))
})

await test('status：done 写 closedAt，reopen 清除', () => {
  const done = items.status(first.uid, 'done', { note: '完成' }).item
  assert.equal(done.status, 'done')
  assert.equal(typeof done.closedAt, 'number')
  const reopened = items.status(first.uid, 'working').item
  assert.equal(reopened.closedAt, undefined)
})

await test('乐观并发：expectedVersion 冲突返回 item_changed', () => {
  const current = items.get(first.uid).item
  assert.throws(
    () => items.update(first.uid, { title: '旧版本' }, { expectedVersion: current.version - 1 }),
    (error) => error.code === 'item_changed',
  )
  const updated = items.update(first.uid, { title: '修 CI（新）' }, { expectedVersion: current.version }).item
  assert.equal(updated.title, '修 CI（新）')
})

// ---------------------------------------------------------------- Needs you

await test('ask → needs_you + needsYouCount + 列表', () => {
  const asked = items.ask(first.uid, '要直接修，还是先出方案？', { options: ['直接修', '先出方案'] }).item
  assert.equal(asked.status, 'needs_you')
  assert.equal(typeof asked.questionEvent, 'number')
  assert.deepEqual(asked.questionOptions, ['直接修', '先出方案'])
  assert.equal(items.needsYouCount(BOT), 1)
  const list = items.list(BOT, { status: 'needs_you' })
  assert.equal(list.items.length, 1)
  assert.equal(list.needsYou, undefined, 'list 只返回 items/hasMore')
})

await test('answer → working + 唤醒会话', () => {
  const before = wakes.length
  const answered = items.answer(first.uid, '直接修', { option: '直接修' }).item
  assert.equal(answered.status, 'working')
  assert.equal(answered.questionEvent, undefined)
  assert.equal(answered.questionOptions, undefined)
  assert.equal(items.needsYouCount(BOT), 0)
  assert.equal(wakes.length, before + 1)
  assert.equal(wakes[wakes.length - 1].sessionId, CHAT)
  assert.match(wakes[wakes.length - 1].text, /直接修/)
  assert.equal(answers.length, 1)
  assert.equal(answers[0].itemUid, first.uid)
  assert.equal(answers[0].answer, '直接修')
})

await test('snooze：Needs you 列表隐藏，unsnooze 恢复', () => {
  items.status(first.uid, 'needs_you').item
  const snoozed = items.snooze(first.uid, Date.now() + 3_600_000).item
  assert.equal(typeof snoozed.snoozedUntil, 'number')
  assert.equal(items.needsYouCount(BOT), 0)
  assert.equal(items.list(BOT, { status: 'needs_you' }).items.length, 0)
  assert.equal(items.list(BOT, { status: 'needs_you', includeSnoozed: true }).items.length, 1)
  // 空更新不应清掉 snooze（否则会出现「没写盘却丢了暂藏」）。
  const noop = items.update(first.uid, {}).item
  assert.equal(noop.snoozedUntil, snoozed.snoozedUntil, '空更新不应清掉 snooze')
  items.unsnooze(first.uid)
  assert.equal(items.needsYouCount(BOT), 1)
})

// ---------------------------------------------------------------- 评论 / 链接 / 改派

await test('comment / link / assign 写事件', () => {
  const commented = items.comment(first.uid, '我先看日志').item
  assert.equal(commented.status, 'needs_you')
  const linked = items.link(first.uid, 'pr', 'https://example.com/pr/1').item
  assert.equal(linked.uid, first.uid)
  const links = items.linksFor(first.uid)
  assert.equal(links.length, 1)
  assert.equal(links[0].kind, 'pr')
  const assigned = items.assign(first.uid, { kind: 'bot', botId: 'bot-other' }, { note: '交给另一个 bot' }).item
  assert.equal(assigned.assignee.kind, 'bot')
  assert.equal(assigned.assignee.botId, 'bot-other')
  const kinds = items.eventsFor(first.uid).map((event) => event.kind)
  for (const kind of ['commented', 'linked', 'reassigned']) assert.ok(kinds.includes(kind), `${kind} 事件应存在`)
})

await test('assign：改派给另一个 bot 会唤醒它的 Home Chat', () => {
  const before = wakes.length
  items.assign(first.uid, { kind: 'bot', botId: 'bot-other' })
  assert.equal(wakes.length, before + 1)
  assert.equal(wakes[wakes.length - 1].sessionId, 'home-bot-other')
  assert.match(wakes[wakes.length - 1].text, /handoff/)
})

await test('remove：删除 item，事件保留', () => {
  const target = items.create({ botId: BOT, chatId: CHAT, title: '临时' }).item
  items.remove(target.uid)
  let error
  try {
    items.get(target.uid)
  } catch (reason) {
    error = reason
  }
  assert.equal(error?.code, 'item-not-found')
  assert.equal(items.eventsFor(first.uid).length > 0, true)
})

// ---------------------------------------------------------------- 工具面

await test('bot_items 工具：create / list / ask / answer', async () => {
  const { botToolDefinitions } = await loadModule('tools/botTools.js')
  const { runWithQuestionSession } = await loadModule('services/questions.js')
  const fakeBots = {
    botIdOfSession: (sessionId) => (sessionId === CHAT ? BOT : undefined),
  }
  const tool = botToolDefinitions(fakeBots, items).find((entry) => entry.name === 'bot_items')
  assert.ok(tool !== undefined, 'bot_items 工具应注册')
  const created = await runWithQuestionSession(CHAT, () => tool.run({ action: 'create', title: '工具创建的工作项' }))
  assert.equal(created.isError, undefined)
  const uid = created.output.uid
  const asked = await runWithQuestionSession(CHAT, () =>
    tool.run({ action: 'status', itemUid: uid, status: 'working' }),
  )
  assert.equal(asked.isError, undefined)
  const ask = await runWithQuestionSession(CHAT, () =>
    tool.run({ action: 'ask', itemUid: uid, text: '继续吗？', options: ['继续', '停下'] }),
  )
  assert.equal(ask.isError, undefined)
  assert.equal(ask.output.status, 'needs_you')
  const list = await runWithQuestionSession(CHAT, () => tool.run({ action: 'list', status: 'needs_you' }))
  assert.equal(list.isError, undefined)
  assert.ok(list.output.items.some((item) => item.uid === uid))
  const linked = await runWithQuestionSession(CHAT, () =>
    tool.run({ action: 'link', itemUid: uid, kind: 'pr', ref: 'https://example.com/pr/1' }),
  )
  assert.equal(linked.isError, undefined)
  assert.ok(items.linksFor(uid).some((link) => link.kind === 'pr' && link.ref.includes('/pr/1')))
})

// ---------------------------------------------------------------- 重启恢复

await test('重启：items / events / nextNumber 恢复', () => {
  const reloaded = new BotItemService(hooks)
  const restored = reloaded.get(first.uid).item
  assert.equal(restored.title, '修 CI（新）')
  assert.equal(restored.status, 'needs_you')
  assert.ok(reloaded.needsYouCount(BOT) >= 1)
  assert.ok(reloaded.eventsFor(first.uid).length >= 5)
  const created = reloaded.create({ botId: BOT, chatId: CHAT, title: '重启后新建' }).item
  assert.ok(created.number >= 4, 'nextNumber 应从持久化恢复')
})

await test('崩溃恢复：事件流 id 回填 + nextNumber 取已有最大值', () => {
  const botDir = path.join(DATA_DIR, 'bot-items', BOT)
  const itemsFile = path.join(botDir, 'items.json')
  const parsed = JSON.parse(fs.readFileSync(itemsFile, 'utf8'))
  const target = parsed.items[0]
  // 模拟崩溃：事件已 append，但 items.json 的 lastEventId 还没更新。
  const injected = {
    id: target.lastEventId + 10,
    itemUid: target.uid,
    kind: 'commented',
    actor: { kind: 'owner' },
    data: { text: 'crash' },
    createdAt: Date.now(),
  }
  fs.appendFileSync(path.join(botDir, 'events.jsonl'), `${JSON.stringify(injected)}\n`, 'utf8')
  // 模拟旧版 items.json 没有 nextNumber。
  delete parsed.nextNumber
  fs.writeFileSync(itemsFile, JSON.stringify(parsed), 'utf8')

  const recovered = new BotItemService(hooks)
  const item = recovered.get(target.uid).item
  assert.ok(item.lastEventId >= injected.id, 'lastEventId 应回填到事件流最大值')
  const maxBefore = Math.max(...recovered.list(BOT, { includeSnoozed: true }).items.map((row) => row.number))
  const next = recovered.create({ botId: BOT, chatId: CHAT, title: '崩溃后新建' }).item
  assert.equal(next.number, maxBefore + 1, '编号不应与已有 item 撞号')
})

// ---------------------------------------------------------------- RPC

await test('RPC：bot.item.* 注册与返回形状', async () => {
  const list = await dispatch('bot.item.list', { botId: BOT })
  assert.equal(list.ok, true)
  assert.ok(Array.isArray(list.value.items))
  assert.equal(typeof list.value.needsYou, 'number')

  const created = await dispatch('bot.item.create', { botId: BOT, chatId: CHAT, title: 'RPC item' })
  assert.equal(created.ok, true)
  const uid = created.value.item.uid

  const got = await dispatch('bot.item.get', { itemUid: uid })
  assert.equal(got.ok, true)
  assert.ok(Array.isArray(got.value.events))
  assert.ok(Array.isArray(got.value.links))

  const working = await dispatch('bot.item.status', { itemUid: uid, status: 'working' })
  assert.equal(working.ok, true)

  const asked = await dispatch('bot.item.ask', { itemUid: uid, question: '继续吗？' })
  assert.equal(asked.ok, true)
  assert.equal(asked.value.item.status, 'needs_you')

  const answered = await dispatch('bot.item.answer', { itemUid: uid, answer: '继续' })
  assert.equal(answered.ok, true)
  assert.equal(answered.value.item.status, 'working')

  const counts = await dispatch('bot.item.counts', { botId: BOT })
  assert.equal(counts.ok, true)
  assert.equal(typeof counts.value.working, 'number')

  const missing = await dispatch('bot.item.get', { itemUid: 'nope' })
  assert.equal(missing.ok, false)
})

// ---------------------------------------------------------------- B-4 P1 增补

await test('B-4：remove 写 removed 事件，工具 snooze/unsnooze/counts 与来源推导', async () => {
  const { botToolDefinitions } = await loadModule('tools/botTools.js')
  const { runWithQuestionSession } = await loadModule('services/questions.js')
  const autoChat = 's-automation-b4'
  const fakeBots = {
    botIdOfSession: (sessionId) => (sessionId === autoChat || sessionId === CHAT ? BOT : undefined),
    botChatKindOfSession: (sessionId) => (sessionId === autoChat ? 'automation' : 'home'),
  }
  const tool = botToolDefinitions(fakeBots, items).find((entry) => entry.name === 'bot_items')
  assert.ok(tool !== undefined)

  // 自动化会话 create → source.kind === 'automation'
  const created = await runWithQuestionSession(autoChat, () =>
    tool.run({ action: 'create', title: '自动化会话建的工作项' }),
  )
  assert.equal(created.isError, undefined)
  assert.equal(created.output.source.kind, 'automation')
  const uid = created.output.uid

  await runWithQuestionSession(autoChat, () => tool.run({ action: 'status', itemUid: uid, status: 'working' }))
  const asked = await runWithQuestionSession(autoChat, () => tool.run({ action: 'ask', itemUid: uid, text: '要合并吗？' }))
  assert.equal(asked.isError, undefined, JSON.stringify(asked))
  const before = await runWithQuestionSession(autoChat, () => tool.run({ action: 'list', status: 'needs_you' }))
  assert.ok(before.output.items.some((item) => item.uid === uid), 'snooze 前应在 needs_you 列表')

  const snoozed = await runWithQuestionSession(autoChat, () => tool.run({ action: 'snooze', itemUid: uid }))
  assert.equal(snoozed.isError, undefined)
  const afterSnooze = await runWithQuestionSession(autoChat, () => tool.run({ action: 'list', status: 'needs_you' }))
  assert.ok(!afterSnooze.output.items.some((item) => item.uid === uid), 'snooze 后 needs_you 列表不含该项')

  const unsnoozed = await runWithQuestionSession(autoChat, () => tool.run({ action: 'unsnooze', itemUid: uid }))
  assert.equal(unsnoozed.isError, undefined)
  const afterUnsnooze = await runWithQuestionSession(autoChat, () => tool.run({ action: 'list', status: 'needs_you' }))
  assert.ok(afterUnsnooze.output.items.some((item) => item.uid === uid), 'unsnooze 后恢复出现在 needs_you')

  const counts = await runWithQuestionSession(autoChat, () => tool.run({ action: 'counts' }))
  assert.equal(counts.isError, undefined)
  assert.equal(counts.output.needsYou, items.counts(BOT).needsYou)
  assert.equal(typeof counts.output.working, 'number')

  items.remove(uid)
  assert.throws(() => items.get(uid), /not found/)
  const evs = items.eventsFor(uid)
  assert.equal(evs[evs.length - 1]?.kind, 'removed', 'remove 后事件流末尾应有 removed 事件')
  assert.ok(!items.list(BOT, { includeSnoozed: true }).items.some((item) => item.uid === uid))
})

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：与其余 bot 验证脚本一致，避免后台句柄让进程挂住。
process.exit(failures.length > 0 ? 1 : 0)
