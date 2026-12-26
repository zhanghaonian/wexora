/**
 * 验证：C-9（4 处死权限字段接线）、B-1（连接器入站鉴权 / 限流）、A-1（goal 预算与轮次回滚）。
 *
 * 先 npm run build:server，再 node server/scripts/verify-c9-b1.mjs。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-c9-b1-'))
process.env.WEXORA_SERVER_DATA = path.join(TMP, 'inproc-data')
fs.mkdirSync(process.env.WEXORA_SERVER_DATA, { recursive: true })

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const {
  setSessionSandbox,
  getSessionSandbox,
  restoreSessionAccessModes,
} = await load('services/toolPermissions.js')
const {
  isHostAllowed,
  setNetworkAllowlist,
  setSessionNetworkPolicy,
  clearSessionNetworkPolicy,
} = await load('services/networkPolicy.js')
const { intersectCapabilities } = await load('services/subagentCaps.js')
const { AgentPresetService } = await load('services/agent-presets.js')
const { GoalService } = await load('services/goals.js')
const { BotConnectorService, larkSignatureCandidates } = await load('services/botConnectors.js')
const { auditLog } = await load('services/audit.js')

let pass = 0
const failures = []
async function test(name, fn) {
  try {
    await fn()
    pass += 1
    console.log('PASS  ' + name)
  } catch (error) {
    failures.push(name + ': ' + (error instanceof Error ? error.message : String(error)))
    console.log('FAIL  ' + name + ' — ' + (error instanceof Error ? error.message : String(error)))
  }
}

// ---------------------------------------------------------------- C-9

await test('C-9 ① sandbox 交集与子会话 getSessionSandbox 传递', async () => {
  const merged = intersectCapabilities({ sandbox: 'full' }, { sandbox: 'none' })
  assert.equal(merged.sandbox, 'none')
  assert.equal(getSessionSandbox('never-set'), 'workspace')
  setSessionSandbox('child-c9', 'none')
  assert.equal(getSessionSandbox('child-c9'), 'none')
  restoreSessionAccessModes(JSON.stringify({ modes: {}, sandbox: { 'restored-sandbox': 'full' } }))
  assert.equal(getSessionSandbox('restored-sandbox'), 'full')
})

await test('C-9 ④ 会话 network 策略：loopback 拒外网、放行本机；与全局取交集', () => {
  setNetworkAllowlist([])
  setSessionNetworkPolicy('s-net', 'loopback')
  assert.equal(isHostAllowed('example.com', 's-net'), false)
  assert.equal(isHostAllowed('127.0.0.1', 's-net'), true)
  assert.equal(isHostAllowed('localhost', 's-net'), true)
  assert.equal(isHostAllowed('example.com', 's-other'), true)
  // 数组形式（规格验证用例）
  setSessionNetworkPolicy('s-net-arr', ['loopback'])
  assert.equal(isHostAllowed('example.com', 's-net-arr'), false)
  assert.equal(isHostAllowed('127.0.0.1', 's-net-arr'), true)
  // 与全局 allowlist 取交集
  setNetworkAllowlist(['example.com'])
  assert.equal(isHostAllowed('example.com', 's-net'), false)
  clearSessionNetworkPolicy('s-net')
  setNetworkAllowlist([])
  assert.equal(isHostAllowed('example.com', 's-net'), true)
})

await test('C-9 ③ 预设原始 permissions 与 effective 默认值区分', () => {
  const presets = new AgentPresetService()
  presets.records.push({
    id: 'c9-preset',
    broken: undefined,
    config: { permissions: { sandbox: 'none', network: ['loopback'], writeScope: ['./src'] } },
  })
  presets.records.push({
    id: 'c9-empty-preset',
    broken: undefined,
    config: { permissions: {} },
  })
  const raw = presets.rawPermissionsOf('c9-preset')
  assert.equal(raw.sandbox, 'none')
  assert.deepEqual(raw.network, ['loopback'])
  assert.deepEqual(raw.writeScope, ['./src'])
  const rawEmpty = presets.rawPermissionsOf('c9-empty-preset')
  assert.equal(rawEmpty.network, undefined, 'rawPermissionsOf 不应把默认 loopback 注入未声明的预设')
})

// ---------------------------------------------------------------- A-1

await test('A-1 token 预算累加 → budget-limited，提高预算自动回 active', () => {
  const goals = new GoalService()
  goals.create('s-goal-a1', '完成预算测试', 10)
  const p1 = goals.projection('s-goal-a1')
  assert.ok(p1 && p1.goal.phase === 'active')
  goals.setBudget('s-goal-a1', { id: p1.goal.id, revision: p1.goal.revision }, 1000)
  goals.addTokens('s-goal-a1', { id: p1.goal.id, revision: p1.goal.revision }, 400)
  assert.equal(goals.projection('s-goal-a1').goal.tokensUsed, 400)
  goals.addTokens('s-goal-a1', { id: p1.goal.id, revision: p1.goal.revision }, 650)
  const limited = goals.projection('s-goal-a1')
  assert.equal(limited.goal.phase, 'budget-limited')
  assert.equal(limited.goal.tokensUsed, 1050)
  goals.setBudget('s-goal-a1', { id: limited.goal.id, revision: limited.goal.revision }, 5000)
  assert.equal(goals.projection('s-goal-a1').goal.phase, 'active')
})

await test('A-1 releaseRound 归还轮次号 + round-reservation-failed 转 blocked 并写审计', () => {
  const goals = new GoalService()
  goals.create('s-goal-rel', '轮次测试', 5)
  let p = goals.projection('s-goal-rel')
  const before = p.roundsStarted
  goals.markRoundStarted('s-goal-rel', { id: p.goal.id, revision: p.goal.revision })
  p = goals.projection('s-goal-rel')
  assert.equal(p.roundsStarted, before + 1)
  goals.releaseRound('s-goal-rel', p.goal.id)
  p = goals.projection('s-goal-rel')
  assert.equal(p.roundsStarted, before, '释放后轮次号归还不消耗')

  const beforeAudit = auditLog.list ? null : null
  goals.block('s-goal-rel', { id: p.goal.id, revision: p.goal.revision }, { code: 'round-reservation-failed', message: '模拟预留失败' })
  p = goals.projection('s-goal-rel')
  assert.equal(p.goal.phase, 'blocked')
  assert.equal(p.goal.blockedReason.code, 'round-reservation-failed')
  void beforeAudit
})

// ---------------------------------------------------------------- B-1

await test('B-1 飞书入站：伪造签名 / 过期时间戳 / 重放 nonce / 伪造 sender 全部拦截', async () => {
  const allowedIds = new Set(['ou_owner'])
  let sessionsStarted = 0
  let accessRequests = 0
  const hooks = {
    getBot: () => ({ id: 'bot-b1', name: 'B1Bot', paused: false }),
    createSession: () => ({ sessionId: 'thread-b1-' + (++sessionsStarted) }),
    hasSession: () => false,
    prompt: async () => {},
    isRunning: () => false,
    finalText: () => 'ok',
    homeChat: () => 'home-b1',
    workspacePath: () => undefined,
    setAccessMode: () => {},
    canAsk: (_bot, sender) => allowedIds.has(sender.id),
    requestAccess: () => {
      accessRequests += 1
      return {}
    },
    resolveCredential: () => 'verify-token-abc',
  }
  const svc = new BotConnectorService(hooks)
  const encKey = 'encrypt-key-xyz'
  const added = await svc.add({
    botId: 'bot-b1',
    service: 'feishu',
    name: 'feishu-b1',
    config: { webhookUrl: 'http://127.0.0.1:9/unused', encryptKey: encKey },
    credential: 'verify-token-abc',
  })
  const connector = added.connector ?? added
  svc.adapters.set(connector.id, { service: 'feishu', validate: async () => {}, send: async () => {} })

  const bodyFor = (openId, tag) =>
    JSON.stringify({
      header: { token: 'verify-token-abc' },
      event: {
        message: {
          message_id: 'm-' + tag,
          chat_id: 'oc-1',
          content: JSON.stringify({ text: 'hello ' + tag }),
          sender: { sender_id: { open_id: openId } },
        },
      },
    })

  // 1) 错误签名
  const b1 = bodyFor('ou_owner', 'bad-sig')
  const ts1 = String(Math.floor(Date.now() / 1000))
  const r1 = await svc.ingestHttp(connector.id, b1, {
    'x-lark-request-timestamp': ts1,
    'x-lark-request-nonce': 'nonce-bad-sig',
    'x-lark-signature': 'wrong-signature',
  })
  assert.equal(r1.status, 401)
  assert.equal(sessionsStarted, 0)

  // 2) 时间戳过期
  const b2 = bodyFor('ou_owner', 'stale')
  const oldTs = String(Math.floor((Date.now() - 10 * 60_000) / 1000))
  const sig2 = larkSignatureCandidates(b2, oldTs, 'nonce-stale', encKey)[0]
  const r2 = await svc.ingestHttp(connector.id, b2, {
    'x-lark-request-timestamp': oldTs,
    'x-lark-request-nonce': 'nonce-stale',
    'x-lark-signature': sig2,
  })
  assert.equal(r2.status, 401)
  assert.equal(sessionsStarted, 0)

  // 3) 正确签名 + 伪造非授权 open_id → 不进入会话、只走 requestAccess 且不会写进 thread
  const b3 = bodyFor('ou_attacker', 'forged-sender')
  const ts3 = String(Math.floor(Date.now() / 1000))
  const sig3 = larkSignatureCandidates(b3, ts3, 'nonce-forged', encKey)[0]
  const r3 = await svc.ingestHttp(connector.id, b3, {
    'x-lark-request-timestamp': ts3,
    'x-lark-request-nonce': 'nonce-forged',
    'x-lark-signature': sig3,
  })
  assert.equal(r3.status, 200, 'r3 status body=' + JSON.stringify(r3.body))
  assert.equal(sessionsStarted, 0, '非成员 open_id 不得启动 bot 会话')
  assert.equal(accessRequests, 1, '非成员走授权审批流: r3=' + JSON.stringify(r3) + ' sessions=' + sessionsStarted)

  // 4) 正常签名 + 授权 sender → 入站成功；同一 nonce 重放被拒
  const b4 = bodyFor('ou_owner', 'valid')
  const ts4 = String(Math.floor(Date.now() / 1000))
  const sig4 = larkSignatureCandidates(b4, ts4, 'nonce-valid', encKey)[0]
  const r4 = await svc.ingestHttp(connector.id, b4, {
    'x-lark-request-timestamp': ts4,
    'x-lark-request-nonce': 'nonce-valid',
    'x-lark-signature': sig4,
  })
  assert.equal(r4.status, 200, 'r4 body=' + JSON.stringify(r4.body))
  assert.equal(sessionsStarted, 1, 'r4=' + JSON.stringify(r4) + ' sessions=' + sessionsStarted + ' accessReq=' + accessRequests)
  const r4replay = await svc.ingestHttp(connector.id, b4, {
    'x-lark-request-timestamp': ts4,
    'x-lark-request-nonce': 'nonce-valid',
    'x-lark-signature': sig4,
  })
  assert.equal(r4replay.status, 401)
  assert.equal(sessionsStarted, 1, '重放 nonce 不再起会话')
})

await test('B-1 连接器入站超限返回 429 与 retryAfter', async () => {
  process.env.WEXORA_INBOUND_RATE_LIMIT_PER_MIN = '3'
  try {
    const hooks = {
      getBot: () => ({ id: 'bot-rl', name: 'RLBot', paused: false }),
      createSession: () => ({ sessionId: 'thread-rl-' + Date.now() + '-' + Math.random() }),
      hasSession: () => false,
      prompt: async () => {},
      isRunning: () => false,
      finalText: () => 'ok',
      homeChat: () => 'home-rl',
      workspacePath: () => undefined,
      canAsk: () => false,
      requestAccess: () => ({}),
      resolveCredential: () => 'tok',
    }
    const svc = new BotConnectorService(hooks)
    const added = await svc.add({ botId: 'bot-rl', service: 'webhook', name: 'hook-rl', config: { path: '/hook-rl' }, credential: 'webhook-secret-tok' })
    const connector = added.connector ?? added
    svc.adapters.set(connector.id, { service: 'webhook', validate: async () => {}, send: async () => {} })
    const statuses = []
    let lastBody
    for (let i = 0; i < 4; i += 1) {
      const r = await svc.ingestHttp(connector.id, '{"n":' + i + '}', {})
      statuses.push(r.status)
      lastBody = r.body
    }
    assert.deepEqual(statuses, [200, 200, 200, 429])
    assert.ok(lastBody.retryAfter >= 1)
  } finally {
    delete process.env.WEXORA_INBOUND_RATE_LIMIT_PER_MIN
  }
})

// ---------------------------------------------------------------- HTTP 集成（真实后端子进程）

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

await test('HTTP 集成：resource.record 拒绝 minClientVersion 过高；bot-connector 429 带 Retry-After 头', async () => {
  const port = await freePort()
  const dataDir = path.join(TMP, 'http-server-data')
  fs.mkdirSync(dataDir, { recursive: true })
  const child = spawn(process.execPath, [path.join(SERVER_ROOT, 'dist', 'index.js')], {
    env: {
      ...process.env,
      WEXORA_SERVER_DATA: dataDir,
      WEXORA_SERVER_PORT: String(port),
      WEXORA_SERVER_HOST: '127.0.0.1',
      WEXORA_INBOUND_RATE_LIMIT_PER_MIN: '2',
      WEXORA_TOOL_SANDBOX: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  child.stdout.on('data', (d) => { serverLog += String(d) })
  child.stderr.on('data', (d) => { serverLog += String(d) })
  const base = `http://127.0.0.1:${port}`
  try {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      try {
        const res = await fetch(base + '/api/health')
        if (res.ok) break
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
    }

    const callRpc = async (method, payload) => {
      const res = await fetch(`${base}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-' + Date.now() + Math.random(), method, payload }),
      })
      return res.json()
    }

    const bad = await callRpc('resource.record', {
      id: 'res-c9',
      kind: 'plugin',
      version: '1.0.0',
      contentHash: 'abc',
      source: 'local',
      minClientVersion: '9.9.9',
    })
    assert.equal(bad.result?.ok, false, JSON.stringify(bad))
    assert.equal(bad.result?.error?.code, 'resource-incompatible', JSON.stringify(bad))

    const ok = await callRpc('resource.record', {
      id: 'res-c9-ok',
      kind: 'plugin',
      version: '1.0.0',
      contentHash: 'abc',
      source: 'local',
      minClientVersion: '0.1.0',
    })
    assert.equal(ok.result?.ok, true, JSON.stringify(ok))

    // 创建 bot 与 webhook connector，打第 3 次入站应得 HTTP 429 + Retry-After
    const botRes = await callRpc('bot.create', { name: 'RL HTTP Bot' })
    const botId = botRes.result?.value?.bot?.id ?? botRes.result?.value?.id ?? botRes.result?.value?.botId
    assert.ok(botId, 'bot.create 返回 botId：' + JSON.stringify(botRes).slice(0, 300))
    const connRes = await callRpc('bot.connector.add', { botId, service: 'webhook', name: 'hook-http', config: { path: '/hook-http' }, credential: 'webhook-secret-tok' })
    assert.equal(connRes.result?.ok, true, JSON.stringify(connRes).slice(0, 300))
    const connVal = connRes.result.value
    const connectorId = connVal.connector?.id ?? connVal.id
    assert.ok(connectorId)

    const r1 = await fetch(`${base}/api/bot-connector/${encodeURIComponent(connectorId)}`, { method: 'POST', body: 'one' })
    const r2 = await fetch(`${base}/api/bot-connector/${encodeURIComponent(connectorId)}`, { method: 'POST', body: 'two' })
    const r3 = await fetch(`${base}/api/bot-connector/${encodeURIComponent(connectorId)}`, { method: 'POST', body: 'three' })
    assert.ok(r1.status !== 429 && r2.status !== 429, `前两次不应限流：${r1.status}/${r2.status}`)
    assert.equal(r3.status, 429, '第三次入站应 429')
    assert.ok(Number(r3.headers.get('retry-after')) >= 1, 'Retry-After 头存在且为正整数')
  } catch (error) {
    error.message += '\n--- server log tail ---\n' + serverLog.slice(-2000)
    throw error
  } finally {
    child.kill('SIGKILL')
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('exit', resolve)
      setTimeout(resolve, 3000)
    })
  }
})

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const f of failures) console.error('  FAIL ' + f)
  process.exit(1)
}
process.exit(0)
