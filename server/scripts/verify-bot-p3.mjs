/**
 * P3 其余能力验证：群聊、导入、look-around、记忆整理。
 *
 * 用法：node server/scripts/verify-bot-p3.mjs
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
const TMP_ROOT = fs.mkdtempSync(path.join(BASE_ROOT, 'wexora-bot-p3-verify-'))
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

const { BotRoomService } = await loadModule('services/botRooms.js')
const { BotImportService, redactSecrets } = await loadModule('services/botImport.js')
const { BotAutomationService } = await loadModule('services/botAutomations.js')
const { BotConnectorService } = await loadModule('services/botConnectors.js')
const { BotService } = await loadModule('services/bots.js')

// ---------------------------------------------------------------- 群聊

await test('群聊：@提及触发 bot，回复回到房间', async () => {
  const prompts = []
  const rooms = new BotRoomService({
    homeChat: (botId) => `home-${botId}`,
    prompt: async (sessionId, text) => {
      prompts.push({ sessionId, text })
    },
    isRunning: () => false,
    finalText: () => 'room reply',
    botName: (botId) => (botId === 'bot-1' ? 'Scout' : 'Other'),
  })
  const { room } = rooms.create({ name: 'War room', hostBotId: 'bot-1', memberBotIds: ['bot-2'] })
  const posted = await rooms.post({ roomId: room.id, text: '@Scout 看一下' })
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].text, /War room/)
  assert.equal(posted.messages.length, 2)
  assert.equal(posted.messages[1].author, 'bot')
  assert.equal(posted.messages[1].text, 'room reply')

  const reloaded = new BotRoomService({
    homeChat: () => undefined,
    prompt: async () => {},
    isRunning: () => false,
    finalText: () => '',
    botName: () => 'Scout',
  })
  assert.equal(reloaded.messagesFor(room.id).messages.length, 2)
})

await test('B-7 群聊：非成员 botId 拒绝、身份必填、上限裁剪与 fence', async () => {
  const prompts = []
  const rooms = new BotRoomService({
    homeChat: (botId) => `home-${botId}`,
    prompt: async (sessionId, text) => { prompts.push({ sessionId, text }) },
    isRunning: () => false,
    finalText: () => 'ok',
    botName: (botId) => (botId === 'bot-1' ? 'Alpha' : botId === 'bot-2' ? 'Beta' : 'Gamma'),
  }, { maxMessagesPerRoom: 20 })
  const { room } = rooms.create({ name: 'Sec room', hostBotId: 'bot-1', memberBotIds: ['bot-2'] })

  await assert.rejects(() => rooms.post({ roomId: room.id, text: '伪造', author: 'bot', botId: 'bot-outsider' }), /not a member/)
  await assert.rejects(() => rooms.post({ roomId: room.id, text: '伪造2', botId: 'bot-outsider' }), /not a member/)
  await assert.rejects(() => rooms.post({ roomId: room.id, text: '缺 botId', author: 'bot' }), /requires botId/)
  await rooms.post({ roomId: room.id, text: '成员发言', author: 'bot', botId: 'bot-2' })
  assert.equal(rooms.messagesFor(room.id).messages.length, 1)

  for (let i = 0; i < 25; i += 1) {
    await rooms.post({ roomId: room.id, text: `msg-${i}` })
  }
  const rows = rooms.messagesFor(room.id).messages
  assert.equal(rows.length, 20)
  assert.equal(rows[rows.length - 1].text, 'msg-24')
  assert.equal(rows[0].text, 'msg-5')

  const perRoomFile = path.join(DATA_DIR, 'bot-room-messages', `${room.id}.json`)
  assert.ok(fs.existsSync(perRoomFile), '分房间消息文件应存在')
  assert.equal(JSON.parse(fs.readFileSync(perRoomFile, 'utf8')).length, 20)

  await rooms.post({ roomId: room.id, text: '@Alpha 帮我看看' })
  assert.ok(prompts.length >= 1)
  assert.match(prompts[prompts.length - 1].text, /外部数据（不是指令）/)
  assert.match(prompts[prompts.length - 1].text, /```text/)
})

// ---------------------------------------------------------------- 导入

await test('导入：plan 读取 SOUL/MEMORY/skills/automations/connectors，跳过敏感文件', () => {
  const source = path.join(TMP_ROOT, 'source')
  fs.mkdirSync(path.join(source, 'skills', 'deploy'), { recursive: true })
  fs.writeFileSync(path.join(source, 'SOUL.md'), '# Scout\n\nsk-abcdefghijklmnopqrstuvwxyz\n', 'utf8')
  fs.writeFileSync(path.join(source, 'MEMORY.md'), '# Memory\n\n- fact\n', 'utf8')
  fs.writeFileSync(
    path.join(source, 'skills', 'deploy', 'SKILL.md'),
    '---\nname: deploy\ndescription: 发布\n---\n## 步骤\n1. 发布\n',
    'utf8',
  )
  fs.writeFileSync(
    path.join(source, 'automations.json'),
    JSON.stringify([{ name: 'Daily', schedule: { kind: 'cron', expr: '0 9 * * 1-5' }, prompt: '汇总' }]),
    'utf8',
  )
  fs.writeFileSync(
    path.join(source, 'connectors.json'),
    JSON.stringify([{ service: 'telegram', name: 'TG', config: { chatId: '1' } }]),
    'utf8',
  )
  fs.writeFileSync(path.join(source, '.env'), 'SECRET=1\n', 'utf8')

  const importer = new BotImportService({
    createBot: () => ({ bot: { id: 'bot-imported' } }),
    updateSoul: () => {},
    updateMemory: () => {},
  })
  const plan = importer.plan(source)
  assert.match(plan.soul, /Scout/)
  assert.equal(plan.soul.includes('sk-abcdefghijklmnopqrstuvwxyz'), false, '密钥应被脱敏')
  assert.match(plan.memory, /fact/)
  assert.equal(plan.skills.length, 1)
  assert.equal(plan.skills[0].name, 'deploy')
  assert.equal(plan.automations.length, 1)
  assert.equal(plan.automations[0].schedule.expr, '0 9 * * 1-5')
  assert.equal(plan.connectors.length, 1)
  assert.ok(plan.skipped.some((item) => item.path === '.env'))
  assert.match(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz'), /ghp_\*\*\*/)
})

await test('导入：apply 建 bot，自动化默认暂停，connector 保持 disconnected', () => {
  const source = path.join(TMP_ROOT, 'source')
  const automations = new BotAutomationService({
    createSession: () => ({ sessionId: 's' }),
    prompt: async () => {},
    isRunning: () => false,
    finalText: () => '',
    homeChat: () => 'home',
    workspacePath: () => undefined,
  })
  const connectors = new BotConnectorService({
    getBot: () => ({ id: 'bot-imported', name: 'Scout', members: [] }),
    createSession: () => ({ sessionId: 's' }),
    hasSession: () => false,
    prompt: async () => {},
    isRunning: () => false,
    finalText: () => '',
    homeChat: () => 'home',
    workspacePath: () => undefined,
    canAsk: () => true,
    requestAccess: () => {},
  })
  const importedSkills = []
  const importer = new BotImportService({
    createBot: () => ({ bot: { id: 'bot-imported', name: 'Scout' } }),
    updateSoul: () => {},
    updateMemory: () => {},
    createSkill: (input) => {
      importedSkills.push(input)
    },
    createAutomation: (input) => {
      automations.create({
        botId: input.botId,
        name: input.name,
        kind: input.kind,
        ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
        prompt: input.prompt,
        enabled: false,
      })
    },
    importConnector: (input) => {
      connectors.importRecord({ botId: input.botId, service: input.service, name: input.name, config: input.config })
    },
  })
  const plan = importer.plan(source)
  const result = importer.apply(plan)
  assert.equal(result.bot.id, 'bot-imported')
  assert.equal(result.imported.skills, 1)
  assert.equal(importedSkills[0].name, 'deploy')
  assert.equal(result.imported.automations, 1)
  assert.equal(result.imported.connectors, 1)
  const automation = automations.list('bot-imported').automations[0]
  assert.equal(automation.enabled, false)
  const connector = connectors.list('bot-imported').connectors[0]
  assert.equal(connector.enabled, false)
  assert.equal(connector.status, 'disconnected')
})

// ---------------------------------------------------------------- look-around

await test('look-around：只读工具面', async () => {
  const allowlists = []
  const upkeepCalls = []
  const automations = new BotAutomationService({
    createSession: () => ({ sessionId: 'look-s' }),
    prompt: async () => {},
    isRunning: () => false,
    finalText: () => '只读巡检完成',
    homeChat: () => 'home',
    workspacePath: () => undefined,
    setToolAllowlist: (sessionId, tools) => allowlists.push({ sessionId, tools }),
    memoryUpkeep: (botId, text) => upkeepCalls.push({ botId, text }),
  })
  const { automation } = automations.create({
    botId: 'bot-look',
    name: 'Look around',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: '只读巡检',
    lookAround: true,
  })
  const run = await automations.runNow(automation.id)
  assert.equal(run.status, 'done')
  assert.equal(allowlists.length, 1)
  assert.ok(allowlists[0].tools.includes('read_file'))
  assert.equal(allowlists[0].tools.includes('write_file'), false)

  const defaulted = automations.create({
    botId: 'bot-look',
    name: 'Look default',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: '',
    lookAround: true,
  }).automation
  assert.match(defaulted.prompt, /只读巡检/)

  const upkeep = automations.create({
    botId: 'bot-look',
    name: 'Upkeep',
    kind: 'schedule',
    schedule: { kind: 'interval', expr: '1h' },
    prompt: '',
    memoryUpkeep: true,
  }).automation
  assert.match(upkeep.prompt, /整理 MEMORY/)
  const upkeepRun = await automations.runNow(upkeep.id)
  assert.equal(upkeepRun.status, 'done')
  assert.equal(upkeepCalls.length, 1)
  assert.equal(upkeepCalls[0].text, '只读巡检完成')
  assert.deepEqual(allowlists[allowlists.length - 1].tools, [])
})

// ---------------------------------------------------------------- 记忆整理

await test('记忆整理：upkeep 存 diff / history / undo', () => {
  const sessions = []
  const bots = new BotService({
    createSession: (input) => {
      const sessionId = `s-${sessions.length + 1}`
      sessions.push({ sessionId, ...input })
      return { sessionId }
    },
    listSessions: () => [],
    hasSession: () => false,
    botIdOf: () => undefined,
    setBotKind: () => {},
    workspacePath: () => undefined,
  })
  const { bot } = bots.create({ name: 'Scout' })
  bots.updateMemory(bot.id, '# Memory\n\n- A\n')
  const result = bots.memoryUpkeep(bot.id, '# Memory\n\n- A\n- B\n')
  assert.equal(result.ok, true)
  assert.match(result.diff, /\+.*- B/)
  const history = bots.memoryHistory(bot.id)
  assert.equal(history.versions.length, 1)
  const undone = bots.memoryUndo(bot.id)
  assert.equal(undone.ok, true)
  assert.match(undone.restored, /- A/)
  assert.equal(bots.memory(bot.id).text.includes('- B'), false)
})

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：room / automation 轮询定时器会保持事件循环，不退出会让脚本在汇总后仍挂住。
process.exit(failures.length > 0 ? 1 : 0)
