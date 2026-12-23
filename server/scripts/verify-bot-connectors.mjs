/**
 * bot 连接器（P2）后端验证。
 *
 * 覆盖：webhook 入站 / 出站、who-can-ask、未授权审批 item、bot_reply 抑制自动回复、
 * 飞书事件归一、连接器 CRUD / test / 持久化、RPC。
 *
 * 用法：node server/scripts/verify-bot-connectors.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-bot-connectors-verify-'))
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

// 本地回调服务器：捕获 webhook 出站。
const received = []
const callbackServer = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => {
    body += String(chunk)
  })
  req.on('end', () => {
    try {
      received.push(JSON.parse(body))
    } catch {
      received.push({ raw: body })
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
})
await new Promise((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const callbackPort = callbackServer.address().port
const callbackUrl = `http://127.0.0.1:${callbackPort}/cb`

const { BotConnectorService, normalizeFeishu } = await loadModule('services/botConnectors.js')
const { canAsk } = await loadModule('services/botAccess.js')
const { registerBotConnectorMethods } = await loadModule('methods/botConnectors.js')
const { dispatch } = await loadModule('rpc/router.js')
const { botToolDefinitions } = await loadModule('tools/botTools.js')
const { runWithQuestionSession } = await loadModule('services/questions.js')

const bot = {
  id: 'bot-verify',
  name: 'Scout',
  folder: 'scout',
  purpose: '',
  avatar: { kind: 'initials', text: 'S' },
  permissionMode: 'workspace-write',
  host: { kind: 'local', name: 'local' },
  members: [],
  connectors: [],
  paused: false,
  firstRun: false,
  createdAt: 0,
  updatedAt: 0,
}
const sessions = []
const prompts = []
const accesses = []
const events = []
const credentials = new Map()
let connectorsRef

const hooks = {
  getBot: () => bot,
  createSession(input) {
    const sessionId = input.sessionId ?? `thread-s-${sessions.length + 1}`
    sessions.push({ sessionId, ...input })
    return { sessionId }
  },
  hasSession: (sessionId) => sessions.some((session) => session.sessionId === sessionId),
  async prompt(sessionId, text) {
    prompts.push({ sessionId, text })
    if (text.includes('reply-tool')) connectorsRef.sendReply(sessionId, 'tool reply')
  },
  isRunning: () => false,
  finalText: () => 'bot 回复',
  homeChat: () => 'home-bot-verify',
  workspacePath: () => undefined,
  canAsk: (record, sender) => canAsk(record, sender),
  requestAccess: (input) => accesses.push(input),
  triggerEvent: (source, payload) => events.push({ source, payload }),
  setCredential: (ref, value) => credentials.set(ref, value),
  resolveCredential: (ref) => credentials.get(ref),
  unsetCredential: (ref) => credentials.delete(ref),
}

const connectors = new BotConnectorService(hooks)
connectorsRef = connectors
registerBotConnectorMethods({ connectors })

const BOT = 'bot-verify'

// ---------------------------------------------------------------- webhook

let webhook

await test('connector.add：webhook 校验 + 凭据落 CredentialsService', async () => {
  const added = await connectors.add({
    botId: BOT,
    service: 'webhook',
    name: 'Webhook',
    config: { path: '/hook', callbackUrl },
    credential: 'secret-token',
  })
  webhook = added.connector
  assert.equal(webhook.status, 'connected')
  assert.match(webhook.credentialRef, /^BOT_CONNECTOR_CONN_/)
  assert.equal(credentials.get(webhook.credentialRef), 'secret-token')
})

await test('未授权 sender：回 note + 建审批 item，不跑会话', async () => {
  const beforePrompts = prompts.length
  const beforeAccess = accesses.length
  const result = await connectors.ingestHttp(webhook.id, '{"hello":"world"}', {})
  assert.equal(result.status, 200)
  assert.equal(prompts.length, beforePrompts)
  assert.equal(accesses.length, beforeAccess + 1)
  assert.equal(accesses[accesses.length - 1].sender.id, 'webhook')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(received.some((item) => String(item.text).includes('成员名单')))
})

await test('授权成员：入站 → 会话 → 最终文本回复', async () => {
  bot.members.push({ id: 'webhook', name: 'Webhook', source: 'webhook' })
  const beforePrompts = prompts.length
  await connectors.ingestHttp(webhook.id, '{"hello":"authorized"}', {})
  assert.equal(prompts.length, beforePrompts + 1)
  assert.match(prompts[prompts.length - 1].text, /外部消息/)
  assert.match(prompts[prompts.length - 1].text, /authorized/)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(received.some((item) => item.text === 'bot 回复'))
  assert.ok(events.length >= 1)
})

await test('bot_reply：直接回复并抑制最终文本', async () => {
  const before = received.length
  await connectors.ingestHttp(webhook.id, '{"action":"reply-tool"}', {})
  await new Promise((resolve) => setTimeout(resolve, 150))
  const replies = received.slice(before).map((item) => item.text)
  assert.ok(replies.includes('tool reply'))
  assert.equal(replies.includes('bot 回复'), false, 'bot_reply 后不应再自动发送最终文本')
})

// ---------------------------------------------------------------- 飞书归一

await test('bot 暂停：入站被忽略', async () => {
  bot.paused = true
  const before = prompts.length
  await connectors.ingestHttp(webhook.id, '{"hello":"paused"}', {})
  assert.equal(prompts.length, before)
  bot.paused = false
})

await test('normalizeFeishu：事件 v2 → 统一消息', () => {
  const message = normalizeFeishu(
    webhook,
    JSON.stringify({
      event: {
        message: {
          chat_id: 'oc_1',
          chat_type: 'p2p',
          message_id: 'm1',
          content: '{"text":"你好"}',
          sender: { sender_id: { open_id: 'ou_1' } },
        },
      },
    }),
  )
  assert.ok(message !== undefined)
  assert.equal(message.text, '你好')
  assert.equal(message.chat.id, 'oc_1')
  assert.equal(message.sender.id, 'ou_1')
  assert.equal(message.chat.kind, 'dm')
})

// ---------------------------------------------------------------- 连接器管理

await test('connector.test / update / remove', async () => {
  const tested = await connectors.test(webhook.id)
  assert.equal(tested.ok, true)
  const updated = await connectors.update(webhook.id, { name: 'Renamed webhook' })
  assert.equal(updated.connector.name, 'Renamed webhook')
  const removed = await connectors.remove(webhook.id)
  assert.equal(removed.removed, true)
  assert.equal(credentials.has(webhook.credentialRef), false, '删除 connector 应清掉凭据')
  let error
  try {
    connectors.get(webhook.id)
  } catch (reason) {
    error = reason
  }
  assert.equal(error?.code, 'connector-not-found')
})

await test('connector.add：不支持的 service 被拒绝', async () => {
  await assert.rejects(
    () => connectors.add({ botId: BOT, service: 'slack', name: 'Slack', config: {}, credential: 'x' }),
    /not supported/,
  )
})

await test('connector.add：校验失败不留下孤儿凭据', async () => {
  const before = credentials.size
  await assert.rejects(
    () => connectors.add({ botId: BOT, service: 'telegram', name: 'TG', config: {} }),
    /token is required/,
  )
  assert.equal(credentials.size, before, '校验失败不应写入凭据')
})

await test('持久化：重启后 connectors 恢复', async () => {
  const added = await connectors.add({
    botId: BOT,
    service: 'webhook',
    name: 'Persisted',
    config: { path: '/persisted', callbackUrl },
    credential: 'persisted-token',
  })
  const reloaded = new BotConnectorService(hooks)
  const list = reloaded.list(BOT).connectors
  assert.ok(list.some((item) => item.id === added.connector.id))
  await reloaded.remove(added.connector.id)
})

// ---------------------------------------------------------------- RPC

await test('RPC：bot.connector.* 注册与返回形状', async () => {
  const added = await dispatch('bot.connector.add', {
    botId: BOT,
    service: 'webhook',
    name: 'RPC webhook',
    config: { path: '/rpc', callbackUrl },
    credential: 'rpc-token',
  })
  assert.equal(added.ok, true)
  const id = added.value.connector.id

  const list = await dispatch('bot.connector.list', { botId: BOT })
  assert.equal(list.ok, true)
  assert.ok(list.value.connectors.some((item) => item.id === id))

  const tested = await dispatch('bot.connector.test', { connectorId: id })
  assert.equal(tested.ok, true)
  assert.equal(tested.value.ok, true)

  const pathResult = await dispatch('bot.connector.path', { connectorId: id })
  assert.equal(pathResult.ok, true)
  assert.equal(pathResult.value.path, `/api/bot-connector/${id}`)

  const removed = await dispatch('bot.connector.remove', { connectorId: id })
  assert.equal(removed.ok, true)
})

// ---------------------------------------------------------------- 汇总

callbackServer.close()
console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：connector 入站轮询定时器会保持事件循环，不退出会让脚本在汇总后仍挂住。
process.exit(failures.length > 0 ? 1 : 0)
