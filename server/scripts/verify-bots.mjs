/**
 * bot 域（P0）后端验证。
 *
 * 覆盖：
 *   1. bot.create：bots.json + home 文件（SOUL / MEMORY / AGENTS / CLAUDE / bot.json）；
 *   2. slug 冲突、名字校验、SOUL 不覆盖、bot.json 归属校验；
 *   3. Home Chat 唯一性、newChat 旧 home 转 chat；
 *   4. SOUL / MEMORY 读写、botPrompt 注入、first-run 清除；
 *   5. 删除保留 / 删除 home；
 *   6. RPC `bot.*` 注册与返回形状。
 *
 * 用法：node server/scripts/verify-bots.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-bots-verify-'))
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

/** 内存版会话挂钩：只记录会话元数据，不跑模型。 */
function makeHooks() {
  const sessions = []
  const accessModes = []
  const duplicated = []
  return {
    sessions,
    accessModes,
    duplicated,
    createSession(input) {
      const sessionId = `s-${sessions.length + 1}`
      sessions.push({ sessionId, updatedAt: Date.now(), ...input })
      return { sessionId }
    },
    listSessions() {
      return sessions.map((session) => ({
        sessionId: session.sessionId,
        title: session.title ?? '',
        updatedAt: session.updatedAt,
        ...(session.botId === undefined ? {} : { botId: session.botId }),
        ...(session.botChatKind === undefined ? {} : { botChatKind: session.botChatKind }),
      }))
    },
    hasSession(sessionId) {
      return sessions.some((session) => session.sessionId === sessionId)
    },
    botIdOf(sessionId) {
      return sessions.find((session) => session.sessionId === sessionId)?.botId
    },
    setBotKind(sessionId, kind) {
      const session = sessions.find((item) => item.sessionId === sessionId)
      if (session !== undefined) session.botChatKind = kind
    },
    workspacePath() {
      return undefined
    },
    setAccessMode(sessionId, mode) {
      accessModes.push({ sessionId, mode })
    },
    duplicateAutomations(sourceBotId, targetBotId) {
      duplicated.push({ sourceBotId, targetBotId })
    },
  }
}

const { BotService, slugifyBotName } = await loadModule('services/bots.js')
const { registerBotMethods } = await loadModule('methods/bots.js')
const { dispatch } = await loadModule('rpc/router.js')

const hooks = makeHooks()
const bots = new BotService(hooks)
registerBotMethods({ bots })

// ---------------------------------------------------------------- 创建 / home

let created

await test('bot.create：索引 + home 文件齐全', () => {
  created = bots.create({
    name: 'Scout',
    purpose: '盯 PR 和 CI',
    avatar: { kind: 'initials', text: 'S', color: 'sky' },
    permissionMode: 'workspace-write',
  })
  const home = path.join(DATA_DIR, 'bots', created.bot.folder)
  assert.equal(fs.existsSync(path.join(DATA_DIR, 'bots.json')), true, 'bots.json 应存在')
  for (const name of ['SOUL.md', 'MEMORY.md', 'AGENTS.md', 'CLAUDE.md', 'bot.json']) {
    assert.equal(fs.existsSync(path.join(home, name)), true, `${name} 应存在`)
  }
  assert.match(fs.readFileSync(path.join(home, 'SOUL.md'), 'utf8'), /Scout/)
  assert.match(fs.readFileSync(path.join(home, 'SOUL.md'), 'utf8'), /盯 PR 和 CI/)
  assert.equal(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n')
  const marker = JSON.parse(fs.readFileSync(path.join(home, 'bot.json'), 'utf8'))
  assert.equal(marker.id, created.bot.id)
  assert.equal(created.homeChatSessionId, hooks.sessions[0].sessionId)
  assert.equal(hooks.sessions[0].botChatKind, 'home')
  assert.deepEqual(
    hooks.accessModes.find((item) => item.sessionId === created.homeChatSessionId),
    { sessionId: created.homeChatSessionId, mode: 'workspace-write' },
  )
})

await test('bot.create：重名自动加后缀', () => {
  const second = bots.create({ name: 'Scout' })
  assert.notEqual(second.bot.folder, created.bot.folder)
  assert.match(second.bot.folder, /-2$/)
})

await test('bot.create：名字校验', () => {
  assert.throws(() => bots.create({ name: '   ' }), /name is required/)
  assert.throws(() => bots.create({ name: 'x'.repeat(65) }), /at most 64/)
})

await test('slugify：中文退回 bot，路径分隔符被清掉', () => {
  assert.equal(slugifyBotName('机器人'), 'bot')
  assert.equal(slugifyBotName('a/b..c'), 'a-b-c')
})

await test('SOUL.md 不覆盖用户内容', () => {
  const home = path.join(DATA_DIR, 'bots', created.bot.folder)
  fs.writeFileSync(path.join(home, 'SOUL.md'), '# 自定义\n', 'utf8')
  bots.update(created.bot.id, { purpose: '改职责' })
  assert.equal(fs.readFileSync(path.join(home, 'SOUL.md'), 'utf8'), '# 自定义\n')
})

await test('bot.json 归属校验：id 不一致拒绝写入', () => {
  const home = path.join(DATA_DIR, 'bots', created.bot.folder)
  const markerFile = path.join(home, 'bot.json')
  const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
  marker.id = 'bot-someone-else'
  fs.writeFileSync(markerFile, JSON.stringify(marker), 'utf8')
  let error
  try {
    bots.update(created.bot.id, { purpose: 'x' })
  } catch (reason) {
    error = reason
  }
  assert.equal(error?.code, 'bot_folder_not_owned')
  marker.id = created.bot.id
  fs.writeFileSync(markerFile, JSON.stringify(marker), 'utf8')
})

// ---------------------------------------------------------------- Home Chat

await test('bot.homeChat：重复调用返回同一会话', () => {
  const first = bots.homeChat(created.bot.id)
  const second = bots.homeChat(created.bot.id)
  assert.equal(first.sessionId, second.sessionId)
})

await test('bot.newChat：旧 home 转 chat，新会话建立', () => {
  const oldId = created.bot.chatSessionId
  const next = bots.newChat(created.bot.id, '第二段')
  assert.notEqual(next.sessionId, oldId)
  const old = hooks.sessions.find((session) => session.sessionId === oldId)
  assert.equal(old.botChatKind, 'chat')
  const chats = bots.chats(created.bot.id).chats
  assert.equal(chats.length, 2)
  assert.equal(chats[0].sessionId, next.sessionId)
})

// ---------------------------------------------------------------- SOUL / MEMORY / prompt

await test('SOUL / MEMORY 读写', () => {
  bots.updateSoul(created.bot.id, '# Scout\n\n只做只读检查。\n')
  assert.match(bots.soul(created.bot.id).text, /只做只读检查/)
  bots.updateMemory(created.bot.id, '# Memory\n\n- 2026-12-22 项目用 pnpm\n')
  const memory = bots.memory(created.bot.id)
  assert.match(memory.text, /pnpm/)
})

await test('botPrompt：包含身份 / 记忆 / first-run', () => {
  const prompt = bots.promptForSession(created.bot.chatSessionId)
  assert.match(prompt, /# Bot identity/)
  assert.match(prompt, /Scout/)
  assert.match(prompt, /pnpm/)
  assert.match(prompt, /# First run/)
  assert.equal(bots.promptForSession('s-not-a-bot'), '')
})

await test('bot_memory 工具语义：remember 去重、forget 按行删除', () => {
  const first = bots.remember(created.bot.id, '2026-12-22 发布窗口是周五')
  const again = bots.remember(created.bot.id, '2026-12-22 发布窗口是周五')
  assert.equal(first.added, true)
  assert.equal(again.added, false)
  // B-3：默认整行精确匹配，子串不会误删
  assert.equal(bots.forget(created.bot.id, '发布窗口是周五').removed, 0)
  const fuzzyRemoved = bots.forget(created.bot.id, '发布窗口是周五', { fuzzy: true })
  assert.equal(fuzzyRemoved.removed, 1)
  assert.doesNotMatch(bots.memory(created.bot.id).text, /发布窗口/)
  // B-3：已有「周会纪要」时 remember('周会') 仍应新增
  assert.equal(bots.remember(created.bot.id, '周会纪要').added, true)
  assert.equal(bots.remember(created.bot.id, '周会').added, true)
  assert.equal(bots.forget(created.bot.id, '周会').removed, 1)
  assert.match(bots.memory(created.bot.id).text, /周会纪要/)
})

await test('onTurnEnd：first-run 清除', () => {
  assert.equal(bots.get(created.bot.id).firstRun, true)
  bots.onTurnEnd(created.bot.chatSessionId)
  assert.equal(bots.get(created.bot.id).firstRun, false)
  assert.doesNotMatch(bots.promptForSession(created.bot.chatSessionId), /# First run/)
})

await test('MEMORY 写保护：非工具删除的行会恢复', () => {
  bots.updateMemory(created.bot.id, '# Memory\n\n- A\n- B\n')
  bots.promptForSession(created.bot.chatSessionId)
  const file = path.join(DATA_DIR, 'bots', created.bot.folder, 'MEMORY.md')
  fs.writeFileSync(file, '# Memory\n\n- A\n', 'utf8')
  bots.onTurnEnd(created.bot.chatSessionId)
  assert.match(fs.readFileSync(file, 'utf8'), /- B/)
})

// ---------------------------------------------------------------- 删除 / RPC

await test('bot.duplicate：复制 home 文件与新 Home Chat', () => {
  const copy = bots.duplicate(created.bot.id)
  assert.notEqual(copy.bot.id, created.bot.id)
  assert.notEqual(copy.bot.folder, created.bot.folder)
  assert.equal(fs.existsSync(path.join(DATA_DIR, 'bots', copy.bot.folder, 'SOUL.md')), true)
  assert.match(fs.readFileSync(path.join(DATA_DIR, 'bots', copy.bot.folder, 'SOUL.md'), 'utf8'), /只做只读检查/)
  assert.notEqual(copy.homeChatSessionId, created.bot.chatSessionId)
  // 自动化复制走 hooks（复制后由 BotAutomationService 落暂停的副本）。
  assert.deepEqual(hooks.duplicated[hooks.duplicated.length - 1], {
    sourceBotId: created.bot.id,
    targetBotId: copy.bot.id,
  })
})

await test('bot.remove：保留 home', () => {
  const target = bots.create({ name: 'Temp' })
  const home = path.join(DATA_DIR, 'bots', target.bot.folder)
  bots.remove(target.bot.id, false)
  assert.equal(fs.existsSync(home), true)
  assert.equal(bots.list().bots.some((bot) => bot.id === target.bot.id), false)
})

await test('bot.remove：删除 home', () => {
  const target = bots.create({ name: 'Temp2' })
  const home = path.join(DATA_DIR, 'bots', target.bot.folder)
  bots.remove(target.bot.id, true)
  assert.equal(fs.existsSync(home), false)
})

await test('RPC：bot.list / bot.get / bot.create 返回形状', async () => {
  const list = await dispatch('bot.list', {})
  assert.equal(list.ok, true)
  assert.ok(Array.isArray(list.value.bots))
  const get = await dispatch('bot.get', { botId: created.bot.id })
  assert.equal(get.ok, true)
  assert.equal(get.value.bot.name, 'Scout')
  const rpcCreated = await dispatch('bot.create', { name: 'Rpc Bot', purpose: 'RPC' })
  assert.equal(rpcCreated.ok, true)
  assert.equal(typeof rpcCreated.value.homeChatSessionId, 'string')
  const missing = await dispatch('bot.get', { botId: 'nope' })
  assert.equal(missing.ok, false)
})

// ---------------------------------------------------------------- 会话装配

await test('会话：botPrompt 注入顺序 + toolList 带 sessionId + bot 元数据', async () => {
  const { SessionService } = await loadModule('services/sessions.js')
  let seen = ''
  let toolSession
  const executor = {
    chatStream: async function* (request) {
      seen = request.messages.find((message) => message.role === 'system')?.content ?? ''
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessions = new SessionService(executor, {
    skillsPrompt: () => 'SKILL_MARKER',
    memoryPrompt: () => 'MEMORY_MARKER',
    botPrompt: (sessionId) => (sessionId === 's-bot-1' ? 'BOT_MARKER' : ''),
    agentPreset: () => 'PRESET_MARKER',
    tools: { run: async () => ({}) },
    toolList: (text, workspace, sessionId) => {
      toolSession = sessionId
      return []
    },
  }, () => ({ provider: 'mock', model: 'mock-chat' }))
  const created = sessions.create({ sessionId: 's-bot-1', botId: 'bot-1', botChatKind: 'home', title: 'Scout' })
  assert.equal(sessions.botIdOf(created.sessionId), 'bot-1')
  assert.equal(sessions.hasSession(created.sessionId), true)
  await sessions.prompt(created.sessionId, { content: [{ type: 'text', text: '你好' }] })
  for (let i = 0; i < 50 && seen.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.ok(seen.includes('BOT_MARKER'), 'botPrompt 应进系统提示')
  assert.ok(seen.indexOf('PRESET_MARKER') < seen.indexOf('SKILL_MARKER'), 'preset 应在技能之前')
  assert.ok(seen.indexOf('SKILL_MARKER') < seen.indexOf('MEMORY_MARKER'), '技能应在记忆之前')
  assert.ok(seen.indexOf('MEMORY_MARKER') < seen.indexOf('BOT_MARKER'), '记忆应在 bot 之前')
  assert.ok(seen.indexOf('BOT_MARKER') < seen.indexOf('# 运行环境'), 'bot 应在动态环境之前')
  assert.equal(toolSession, created.sessionId, 'toolList 应收到 sessionId')
  sessions.setBotKind(created.sessionId, 'chat')
  assert.equal(sessions.list().items.find((item) => item.sessionId === created.sessionId).botChatKind, 'chat')
})

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：与其余 bot 验证脚本一致，避免后台句柄让进程挂住。
process.exit(failures.length > 0 ? 1 : 0)
