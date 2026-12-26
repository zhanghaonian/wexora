/**
 * P4 平台化验证：文件夹 / 模板 / 搜索 / 用量 / 审计。
 *
 * 用法：node server/scripts/verify-bot-p4.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE_ROOT = process.platform === 'win32' ? 'D:/tmp' : os.tmpdir()
fs.mkdirSync(BASE_ROOT, { recursive: true })
const TMP_ROOT = fs.mkdtempSync(path.join(BASE_ROOT, 'wexora-bot-p4-verify-'))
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

const { BotService } = await loadModule('services/bots.js')
const { BotItemService } = await loadModule('services/botItems.js')
const { BotAutomationService } = await loadModule('services/botAutomations.js')
const { BotConnectorService } = await loadModule('services/botConnectors.js')
const { BotWorkerService } = await loadModule('services/botWorkers.js')
const { BotRoomService } = await loadModule('services/botRooms.js')
const { SkillService } = await loadModule('services/skills.js')
const { registerBotMethods } = await loadModule('methods/bots.js')
const { dispatch } = await loadModule('rpc/router.js')
const { recordUsage } = await loadModule('services/usage.js')
const { auditLog } = await loadModule('services/audit.js')

const sessions = []
const bots = new BotService({
  createSession: (input) => {
    const sessionId = `s-${sessions.length + 1}`
    sessions.push({ sessionId, ...input })
    return { sessionId }
  },
  listSessions: () => sessions.map((session) => ({ sessionId: session.sessionId, title: session.title ?? '', updatedAt: 0 })),
  hasSession: () => false,
  botIdOf: () => undefined,
  setBotKind: () => {},
  workspacePath: () => undefined,
})
const botItems = new BotItemService({})
const automations = new BotAutomationService({
  createSession: () => ({ sessionId: 'auto-s' }),
  prompt: async () => {},
  isRunning: () => false,
  finalText: () => 'ok',
  homeChat: () => 'home',
  workspacePath: () => undefined,
})
const skills = new SkillService()
const connectorCredentials = new Map()
const connectors = new BotConnectorService({
  getBot: (botId) => bots.get(botId),
  createSession: () => ({ sessionId: 'conn-s' }),
  hasSession: () => false,
  prompt: async () => {},
  isRunning: () => false,
  finalText: () => '',
  homeChat: () => 'home',
  workspacePath: () => undefined,
  canAsk: () => true,
  requestAccess: () => {},
  setCredential: (ref, value) => connectorCredentials.set(ref, value),
  resolveCredential: (ref) => connectorCredentials.get(ref),
})
const runningWorkers = new Set()
const workers = new BotWorkerService({
  workspacePath: () => undefined,
  homeDir: () => path.join(DATA_DIR, 'bots', 'delete-bot'),
  createWorktree: () => undefined,
  createSession: () => {
    const sessionId = `worker-s-${runningWorkers.size + 1}`
    runningWorkers.add(sessionId)
    return { sessionId }
  },
  prompt: async () => {},
  isRunning: (sessionId) => runningWorkers.has(sessionId),
  finalText: () => 'worker report',
  cancel: (sessionId) => runningWorkers.delete(sessionId),
  homeChat: () => 'home',
  wake: () => {},
})
const rooms = new BotRoomService({
  homeChat: () => 'home',
  prompt: async () => {},
  isRunning: () => false,
  finalText: () => '',
  botName: () => 'Bot',
})
const fakeSessions = {
  list: () => ({ items: sessions.map((session) => ({ sessionId: session.sessionId, botId: session.botId })) }),
}
registerBotMethods({ bots, botItems, automations, connectors, workers, rooms, skills, sessions: fakeSessions })

// ---------------------------------------------------------------- 文件夹

await test('文件夹：create / move / reorder / remove', () => {
  const { bot } = bots.create({ name: 'Scout' })
  const folderA = bots.folderCreate({ name: 'Coding' }).folder
  const folderB = bots.folderCreate({ name: 'Ops' }).folder
  assert.equal(bots.folderList().folders.length, 2)
  bots.folderMove(bot.id, folderA.id)
  assert.equal(bots.get(bot.id).folderId, folderA.id)
  bots.folderReorder([folderB.id, folderA.id])
  assert.equal(bots.folderList().folders[0].id, folderB.id)
  bots.folderRemove(folderA.id)
  assert.equal(bots.get(bot.id).folderId, undefined)
})

// ---------------------------------------------------------------- 模板

await test('模板：12 个；create 应用 SOUL + 默认暂停的自动化', async () => {
  const list = await dispatch('bot.template.list', {})
  assert.equal(list.ok, true)
  assert.equal(list.value.templates.length, 12)
  const created = await dispatch('bot.create', { name: 'Reviewer', templateId: 'pr-review' })
  assert.equal(created.ok, true)
  const botId = created.value.bot.id
  assert.match(bots.soul(botId).text, /PR Reviewer/)
  const rows = automations.list(botId).automations
  assert.ok(rows.length >= 2)
  assert.ok(rows.every((row) => row.enabled === false))
  assert.ok(rows.some((row) => row.kind === 'schedule'))
  assert.ok(rows.some((row) => row.kind === 'event'))
})


await test('A-3：模板事件自动化收到 pull_request.opened 真的触发，GitHub 轮询产出结构化事件载荷', async () => {
  const { pollGitHubOnce } = await loadModule('services/botConnectors.js')
  const created = await dispatch('bot.create', { name: 'ReviewerLive', templateId: 'pr-review' })
  assert.equal(created.ok, true)
  const botId = created.value.bot.id
  const evAuto = automations.list(botId).automations.find((a) => a.kind === 'event' && a.event?.filter?.event === 'pull_request.opened')
  assert.ok(evAuto !== undefined, '模板应创建 pull_request.opened 事件自动化')
  automations.resume(evAuto.id)
  const runs = await automations.triggerEvent('github', { event: 'pull_request.opened', number: 77, repo: 'o/r' })
  const mine = runs.find((r) => r.automationId === evAuto.id)
  assert.ok(mine !== undefined, '模板事件自动化应被触发')
  assert.equal(mine.status, 'done')

  const captured = []
  await pollGitHubOnce({
    connector: { id: 'gh-conn', service: 'github', config: { repo: 'o/r' } },
    store: { seenKey: () => false },
    listGitHub: async ({ kind }) => kind === 'pr' ? [{ number: 9, title: 'Add feature', url: 'https://example/pr/9', author: { login: 'octo' } }] : [],
    ingest: async (message) => { captured.push(message) },
  }, false)
  assert.equal(captured.length, 1)
  assert.equal(captured[0].eventPayload?.event, 'pull_request.opened')
  assert.equal(captured[0].eventPayload?.repo, 'o/r')
})

// ---------------------------------------------------------------- 搜索

await test('搜索：bot 名字 / item 标题', async () => {
  const { bot } = bots.create({ name: 'SearchBot', purpose: '找东西' })
  botItems.create({ botId: bot.id, chatId: 's-search', title: '修 CI 失败' })
  const byBot = await dispatch('bot.search', { query: 'SearchBot' })
  assert.equal(byBot.ok, true)
  assert.ok(byBot.value.bots.some((item) => item.id === bot.id))
  const byItem = await dispatch('bot.search', { query: 'CI 失败' })
  assert.equal(byItem.ok, true)
  assert.ok(byItem.value.items.some((item) => item.title === '修 CI 失败'))
})

// ---------------------------------------------------------------- 用量

await test('用量：按 bot 聚合 token / 成本', async () => {
  const { bot } = bots.create({ name: 'UsageBot' })
  const created = bots.homeChat(bot.id)
  recordUsage({
    sessionId: created.sessionId,
    provider: 'mock',
    model: 'mock-chat',
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  })
  const usage = await dispatch('bot.usage', { botId: bot.id })
  assert.equal(usage.ok, true)
  assert.equal(usage.value.calls, 1)
  assert.equal(usage.value.inputTokens, 10)
  assert.equal(usage.value.outputTokens, 5)
  assert.ok(usage.value.cost >= 0)
})

// ---------------------------------------------------------------- 审计

await test('审计：bot 事件可过滤', async () => {
  const { bot } = bots.create({ name: 'AuditBot' })
  auditLog.record({ type: 'bot.updated', target: bot.id, outcome: 'ok', data: { botId: bot.id } })
  bots.pause(bot.id)
  const audit = await dispatch('bot.audit', { botId: bot.id })
  assert.equal(audit.ok, true)
  assert.ok(audit.value.entries.some((entry) => entry.type === 'bot.updated' && entry.target === bot.id))
  assert.ok(audit.value.entries.some((entry) => entry.type === 'bot.paused' && entry.target === bot.id))
})

// ---------------------------------------------------------------- 删除副作用

await test('删除 bot：停自动化 / 连接器 / worker，移除群聊', async () => {
  const { bot } = bots.create({ name: 'DeleteBot' })
  automations.create({
    botId: bot.id,
    name: 'Delete auto',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: 'x',
  })
  await connectors.add({
    botId: bot.id,
    service: 'webhook',
    name: 'Delete webhook',
    config: { path: '/delete' },
    credential: 'token',
  })
  const worker = workers.start({ botId: bot.id, prompt: '长任务', worktree: false }).worker
  const room = rooms.create({ name: 'Delete room', hostBotId: bot.id, memberBotIds: [] }).room

  const removed = await dispatch('bot.remove', { botId: bot.id })
  assert.equal(removed.ok, true)
  assert.equal(automations.list(bot.id).automations.length, 0)
  assert.equal(connectors.list(bot.id).connectors.length, 0)
  assert.equal(workers.get(worker.id).status, 'stopped')
  assert.equal(rooms.list().rooms.some((item) => item.id === room.id), false)
})

// ---------------------------------------------------------------- 重载

await test('reload：从磁盘重建内存索引', () => {
  const { bot } = bots.create({ name: 'ReloadBot' })
  const file = path.join(DATA_DIR, 'bots.json')
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  parsed.bots = parsed.bots.filter((item) => item.id !== bot.id)
  fs.writeFileSync(file, JSON.stringify(parsed), 'utf8')
  bots.reload()
  assert.equal(bots.list().bots.some((item) => item.id === bot.id), false)
})

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：worker / automation 轮询定时器会保持事件循环，不退出会让脚本在汇总后仍挂住。
process.exit(failures.length > 0 ? 1 : 0)
