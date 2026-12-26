/**
 * B-2 / B-3 / B-5 后端验证。
 *
 * B-2 人工闸门 fail-closed：
 *   - 定时 / 自动触发（无会话）→ checkpoint 挂起运行（waiting-decision），不取默认值放行；
 *   - 审批超时 → 节点 failed（on_timeout=fail 默认），不放行；
 *   - 只有显式 on_timeout / allow_default 才改变行为；
 *   - 正常人工批准仍然通过；挂起后 resumeWithDecision 可以继续。
 * B-3 bot 的模型 / 预设 / 权限档位真正落到会话上：
 *   - BotsService.create → createSession 带 agentPreset / model / permissionMode；
 *   - 连接器 thread 会话同样按 bot 配置走；
 *   - 没配模型的 bot 不覆盖全局默认。
 * B-5 连接器入站去重 / offset 持久化：
 *   - 同一 platformId 投两次 → 只起一个会话、只跑一次 prompt；
 *   - 重启（新服务实例）后去重键仍生效；
 *   - Telegram offset 落盘，新实例读回；
 *   - GitHub bootstrap 不重灌存量 PR，只 ingest 新增；
 *   - 同一 thread 串行执行。
 *
 * 用法：node server/scripts/verify-bot-optimizations.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-bot-opt-verify-'))
const DATA_DIR = path.join(TMP_ROOT, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })
process.env.WEXORA_SERVER_DATA = DATA_DIR

const loadModule = (name) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', name)))

const { WorkflowService } = await loadModule('services/workflows.js')
const { BotService } = await loadModule('services/bots.js')
const { BotConnectorService, ConnectorStateStore, pollGitHubOnce } = await loadModule(
  'services/botConnectors.js',
)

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

const tools = {
  async run(name, args) {
    return { output: { tool: name, args } }
  },
}
const llm = {
  async chat() {
    return 'ok'
  },
}

// ------------------------------------------------------------------ B-2

/** 一个「人工闸门 → 下游节点」的最小工作流。 */
function gateSpec(overrides = {}) {
  return {
    id: overrides.id ?? 'b2-gate',
    name: 'B-2 gate',
    version: '1',
    nodes: [
      {
        id: 'gate',
        type: 'checkpoint',
        title: '人工闸门',
        options: [{ id: 'approve', label: '通过', kind: 'approve' }],
        default_decision: 'approve',
        on_reject: 'fail',
        ...overrides.node,
      },
      { id: 'after', type: 'tool', tool: 'noop', depends_on: ['gate'] },
    ],
  }
}

await test('B-2 定时运行（无会话）→ checkpoint 挂起，不放行', async () => {
  const svc = new WorkflowService({ tools, llm })
  await svc.save(gateSpec({ id: 'b2-nosession' }))
  const run = await svc.run('b2-nosession', {}, '')
  assert.equal(run.status, 'waiting-decision', `状态应为 waiting-decision，实际 ${run.status}`)
  assert.equal(run.waiting?.nodeId, 'gate')
  assert.equal(run.nodes.gate.status, 'waiting', '闸门节点应保持 waiting')
  assert.equal(run.nodes.after, undefined, '下游节点不得执行')
  assert.equal(run.nodes.gate.output, undefined, '闸门不得产出默认决策')
  const cp = svc.checkpoint(run.runId)
  assert.equal(cp.autoDecided, true, '未经人工确认的闸门应记为 autoDecided')
  assert.equal(cp.waiting.nodeId, 'gate')
  assert.equal(cp.autoDecisions.length, 1)
  assert.equal(cp.autoDecisions[0].outcome, 'unavailable')
})

await test('B-2 正常人工批准仍然通过', async () => {
  const svc = new WorkflowService({
    tools,
    llm,
    waitForDecision: async () => ({ decision: 'approve', outcome: 'approved' }),
  })
  await svc.save(gateSpec({ id: 'b2-approve' }))
  const run = await svc.run('b2-approve', {}, 'session-b2-approve')
  assert.equal(run.status, 'finished', `状态应为 finished，实际 ${run.status} / ${run.error}`)
  assert.equal(run.nodes.gate.status, 'finished')
  assert.equal(run.nodes.after.status, 'finished', '下游节点应执行')
  const cp = svc.checkpoint(run.runId)
  assert.equal(cp.autoDecided, false, '人工批准不算 autoDecided')
})

await test('B-2 审批超时 → 节点 failed，不放行（fail-closed）', async () => {
  const svc = new WorkflowService({
    tools,
    llm,
    checkpointTimeoutMs: 80,
    waitForDecision: () => new Promise(() => {}),
  })
  await svc.save(gateSpec({ id: 'b2-timeout' }))
  const run = await svc.run('b2-timeout', {}, 'session-b2-timeout')
  assert.equal(run.status, 'failed', `状态应为 failed，实际 ${run.status}`)
  assert.equal(run.nodes.gate.status, 'failed', '超时节点应 failed')
  assert.match(run.nodes.gate.error, /超时/)
  assert.equal(run.nodes.after, undefined, '下游节点不得执行')
  assert.equal(run.nodes.gate.output, undefined, '不得回落默认决策放行')
})

await test('B-2 超时 + on_timeout=reject → 按驳回处理', async () => {
  const svc = new WorkflowService({
    tools,
    llm,
    checkpointTimeoutMs: 80,
    waitForDecision: () => new Promise(() => {}),
  })
  await svc.save(
    gateSpec({
      id: 'b2-timeout-reject',
      node: {
        options: [
          { id: 'approve', label: '通过', kind: 'approve' },
          { id: 'reject', label: '驳回', kind: 'reject' },
        ],
        on_timeout: 'reject',
      },
    }),
  )
  const run = await svc.run('b2-timeout-reject', {}, 'session-b2-reject')
  assert.equal(run.status, 'failed')
  assert.match(run.nodes.gate.error, /驳回/)
  assert.equal(run.nodes.after, undefined)
})

await test('B-2 超时 + allow_default/on_timeout=default → 只有显式声明才取默认值', async () => {
  const svc = new WorkflowService({
    tools,
    llm,
    checkpointTimeoutMs: 80,
    waitForDecision: () => new Promise(() => {}),
  })
  await svc.save(
    gateSpec({
      id: 'b2-allow-default',
      node: { allow_default: true, on_timeout: 'default' },
    }),
  )
  const run = await svc.run('b2-allow-default', {}, 'session-b2-default')
  assert.equal(run.status, 'finished', `状态应为 finished，实际 ${run.status} / ${run.error}`)
  assert.equal(run.nodes.after.status, 'finished')
  const cp = svc.checkpoint(run.runId)
  assert.equal(cp.autoDecided, true, '超时回落默认值必须留痕')
  assert.equal(cp.autoDecisions[0].outcome, 'timeout')
})

await test('B-2 旧契约裸字符串歧义（多选项 + 等于 default）→ fail-closed 挂起', async () => {
  const svc = new WorkflowService({
    tools,
    llm,
    waitForDecision: async () => 'approve',
  })
  await svc.save(
    gateSpec({
      id: 'b2-ambiguous',
      node: {
        options: [
          { id: 'approve', label: '通过', kind: 'approve' },
          { id: 'reject', label: '驳回', kind: 'reject' },
        ],
      },
    }),
  )
  const run = await svc.run('b2-ambiguous', {}, 'session-b2-ambiguous')
  assert.equal(run.status, 'waiting-decision', `状态应为 waiting-decision，实际 ${run.status}`)
  assert.equal(run.nodes.after, undefined)
})

await test('B-2 单选项裸字符串 approve → 通过', async () => {
  const svc = new WorkflowService({ tools, llm, waitForDecision: async () => 'approve' })
  await svc.save(gateSpec({ id: 'b2-bare-approve' }))
  const run = await svc.run('b2-bare-approve', {}, 'session-b2-bare')
  assert.equal(run.status, 'finished', `状态应为 finished，实际 ${run.status} / ${run.error}`)
  assert.equal(run.nodes.after.status, 'finished')
})

await test('B-2 挂起后 resumeWithDecision(approve) 可以继续', async () => {
  const svc = new WorkflowService({ tools, llm })
  await svc.save(gateSpec({ id: 'b2-resume' }))
  const run = await svc.run('b2-resume', {}, '')
  assert.equal(run.status, 'waiting-decision')
  const resumed = await svc.resumeWithDecision(run.runId, 'approve')
  assert.equal(resumed.status, 'finished', `状态应为 finished，实际 ${resumed.status} / ${resumed.error}`)
  assert.equal(resumed.nodes.gate.status, 'finished')
  assert.equal(resumed.nodes.after.status, 'finished')
  const cp = svc.checkpoint(run.runId)
  assert.equal(cp.autoDecided, false, '人工补投决策后 autoDecided 应清除')
})

await test('B-2 挂起后直接 resume() 被拒绝（必须显式给决策）', async () => {
  const svc = new WorkflowService({ tools, llm })
  await svc.save(gateSpec({ id: 'b2-resume-guard' }))
  const run = await svc.run('b2-resume-guard', {}, '')
  await assert.rejects(() => svc.resume(run.runId), /resumeWithDecision/)
})

await test('B-2 校验拒绝非法 on_timeout', async () => {
  const svc = new WorkflowService({ tools, llm })
  assert.throws(
    () =>
      svc.save({
        id: 'b2-bad-policy',
        name: 'bad',
        version: '1',
        nodes: [
          {
            id: 'gate',
            type: 'checkpoint',
            options: [{ id: 'approve', label: '通过', kind: 'approve' }],
            default_decision: 'approve',
            on_timeout: 'yolo',
          },
        ],
      }),
    /on_timeout 非法/,
  )
})

// ------------------------------------------------------------------ B-3

const BOT_MODEL = { provider: 'p1', model: 'm1', reasoningEffort: 'high' }

function botHooks() {
  const created = []
  const access = []
  const hooks = {
    created,
    access,
    createSession(input) {
      created.push(input)
      return { sessionId: `s-${created.length}` }
    },
    listSessions: () => [],
    hasSession: () => true,
    botIdOf: () => undefined,
    setBotKind: () => {},
    workspacePath: () => undefined,
    setAccessMode: (sessionId, mode) => access.push([sessionId, mode]),
  }
  return hooks
}

await test('B-3 bot 配置非默认模型/预设 → 会话创建时带上（BotService.create）', async () => {
  const hooks = botHooks()
  const svc = new BotService(hooks)
  const { bot } = svc.create({
    name: 'ModelBot',
    agentPreset: 'preset-x',
    model: BOT_MODEL,
    permissionMode: 'read-only',
  })
  const home = hooks.created.find((item) => item.botId === bot.id)
  assert.ok(home, '应创建 home 会话')
  assert.equal(home.agentPreset, 'preset-x')
  assert.deepEqual(home.model, BOT_MODEL)
  assert.equal(home.permissionMode, 'read-only')
  assert.deepEqual(hooks.access, [[bot.chatSessionId, 'read-only']], '权限档位应应用到会话')
})

await test('B-3 没配模型的 bot 不覆盖全局默认', async () => {
  const hooks = botHooks()
  const svc = new BotService(hooks)
  const { bot } = svc.create({ name: 'PlainBot' })
  const home = hooks.created.find((item) => item.botId === bot.id)
  assert.ok(home, '应创建 home 会话')
  assert.equal('agentPreset' in home, false)
  assert.equal('model' in home, false)
  assert.equal(home.permissionMode, 'workspace-write', '未指定时用默认权限档位')
})

await test('B-3 连接器 thread 会话同样按 bot 的模型/预设/权限档位走', async () => {
  const hooks = botHooks()
  const svc = new BotService(hooks)
  const { bot } = svc.create({
    name: 'ConnBot',
    agentPreset: 'preset-conn',
    model: BOT_MODEL,
    permissionMode: 'read-only',
  })
  const connCreated = []
  const connAccess = []
  const conn = new BotConnectorService({
    getBot: (botId) => {
      assert.equal(botId, bot.id)
      return bot
    },
    createSession: (input) => {
      connCreated.push(input)
      return { sessionId: input.sessionId ?? 'thread-x' }
    },
    setAccessMode: (sessionId, mode) => connAccess.push([sessionId, mode]),
    hasSession: () => false,
    prompt: async () => {},
    isRunning: () => false,
    finalText: () => 'reply',
    homeChat: () => bot.chatSessionId,
    workspacePath: () => undefined,
    canAsk: () => true,
    setCredential: () => {},
    resolveCredential: () => 'tok',
  })
  const { connector } = await conn.add({
    botId: bot.id,
    service: 'webhook',
    name: 'wh',
    config: { path: '/hook' },
    credential: 'tok',
  })
  await conn.ingest({
    id: 'in-1',
    platformId: 'evt-1',
    connectorId: connector.id,
    service: 'webhook',
    chat: { id: 'chat-1', kind: 'thread', title: 'T' },
    sender: { id: 'u1', name: 'U', source: 'webhook' },
    text: 'hi',
    receivedAt: Date.now(),
  })
  assert.equal(connCreated.length, 1, '应创建 thread 会话')
  assert.equal(connCreated[0].agentPreset, 'preset-conn')
  assert.deepEqual(connCreated[0].model, BOT_MODEL)
  assert.equal(connCreated[0].permissionMode, 'read-only')
  assert.deepEqual(connAccess, [[connCreated[0].sessionId, 'read-only']])
})

// ------------------------------------------------------------------ B-5

function connectorHarness() {
  const state = { sessions: [], prompts: 0, inFlight: 0, maxInFlight: 0, texts: [] }
  const hooks = {
    getBot: () => state.bot,
    createSession: (input) => {
      state.sessions.push(input)
      return { sessionId: input.sessionId ?? 'thread-x' }
    },
    hasSession: () => false,
    prompt: async (sessionId, text) => {
      state.prompts += 1
      state.inFlight += 1
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
      await new Promise((resolve) => setTimeout(resolve, 15))
      state.texts.push(text)
      state.inFlight -= 1
    },
    isRunning: () => false,
    finalText: () => 'reply',
    homeChat: () => 'home-1',
    workspacePath: () => undefined,
    canAsk: () => true,
    setCredential: () => {},
    resolveCredential: () => 'tok',
  }
  const service = new BotConnectorService(hooks)
  return { service, state }
}

function inbound(connectorId, platformId, text) {
  return {
    id: `in-${platformId}`,
    platformId,
    connectorId,
    service: 'webhook',
    chat: { id: 'chat-1', kind: 'thread', title: 'T' },
    sender: { id: 'u1', name: 'U', source: 'webhook' },
    text,
    receivedAt: Date.now(),
  }
}

await test('B-5 同一 platformId 投两次 → 只起一个会话、只跑一次 prompt', async () => {
  const { service, state } = connectorHarness()
  state.bot = { id: 'bot-5a', name: 'B', permissionMode: 'default', paused: false }
  const { connector } = await service.add({
    botId: 'bot-5a',
    service: 'webhook',
    name: 'wh',
    config: { path: '/hook' },
    credential: 'tok',
  })
  await service.ingest(inbound(connector.id, 'evt-dup', '第一条'))
  await service.ingest(inbound(connector.id, 'evt-dup', '第一条（重投）'))
  assert.equal(state.sessions.length, 1, '只应建一个 thread 会话')
  assert.equal(state.prompts, 1, '只应跑一次 prompt')
})

await test('B-5 重启（新服务实例）后去重键仍生效', async () => {
  const first = connectorHarness()
  first.state.bot = { id: 'bot-5b', name: 'B', permissionMode: 'default', paused: false }
  const { connector } = await first.service.add({
    botId: 'bot-5b',
    service: 'webhook',
    name: 'wh',
    config: { path: '/hook' },
    credential: 'tok',
  })
  await first.service.ingest(inbound(connector.id, 'evt-restart', 'x'))
  assert.equal(first.state.prompts, 1)

  const second = connectorHarness()
  second.state.bot = first.state.bot
  await second.service.start()
  await second.service.ingest(inbound(connector.id, 'evt-restart', 'x'))
  assert.equal(second.state.sessions.length, 0, '重启后重放同一事件不应再建会话')
  assert.equal(second.state.prompts, 0, '重启后重放同一事件不应再跑 prompt')
  await second.service.stop()
})

await test('B-5 Telegram offset 落盘，新实例读回', async () => {
  const id = 'conn-tg-offset'
  const a = new ConnectorStateStore(id)
  assert.equal(a.offsetValue(), 0)
  a.setOffset(42)
  const b = new ConnectorStateStore(id)
  assert.equal(b.offsetValue(), 42, '新实例应读回已落盘的 offset')
  const file = path.join(DATA_DIR, 'bot-connectors', id, 'offset.json')
  assert.ok(fs.existsSync(file), `offset.json 应落盘：${file}`)
})

await test('B-5 GitHub bootstrap 不重灌存量 PR，只 ingest 新增', async () => {
  const id = 'conn-gh-bootstrap'
  const store = new ConnectorStateStore(id)
  const ingested = []
  let prs = [{ number: 1, title: '存量 PR', url: 'u1', author: { login: 'a' } }]
  const ctx = {
    connector: { id, service: 'github', config: { repo: 'o/r' } },
    store,
    listGitHub: async ({ kind }) => (kind === 'pr' ? prs : []),
    ingest: async (message) => {
      ingested.push(message)
    },
  }
  await pollGitHubOnce(ctx, true)
  assert.equal(ingested.length, 0, 'bootstrap 轮不应建会话')
  assert.equal(store.hasSeen(`${id}:pr-1`), true, 'bootstrap 应把存量 PR 记进去重表')

  prs = [...prs, { number: 2, title: '新 PR', url: 'u2', author: { login: 'b' } }]
  await pollGitHubOnce(ctx, false)
  assert.deepEqual(
    ingested.map((item) => item.platformId),
    ['pr-2'],
    '只应 ingest 新增的 PR，存量不重灌',
  )

  // 重启：新 store 实例 + 新 ctx，重放同样的列表 → 不再 ingest。
  const store2 = new ConnectorStateStore(id)
  const ingested2 = []
  await pollGitHubOnce({ ...ctx, store: store2, ingest: async (m) => ingested2.push(m) }, true)
  assert.equal(ingested2.length, 0, '重启后不应重灌任何存量 PR')
})

await test('B-5 同一 thread 会话串行执行（不并发跑同一会话）', async () => {
  const { service, state } = connectorHarness()
  state.bot = { id: 'bot-5c', name: 'B', permissionMode: 'default', paused: false }
  const { connector } = await service.add({
    botId: 'bot-5c',
    service: 'webhook',
    name: 'wh',
    config: { path: '/hook' },
    credential: 'tok',
  })
  await Promise.all([
    service.ingest(inbound(connector.id, 'evt-a', 'A')),
    service.ingest(inbound(connector.id, 'evt-b', 'B')),
    service.ingest(inbound(connector.id, 'evt-c', 'C')),
  ])
  assert.equal(state.prompts, 3, '三条不同事件都应执行')
  assert.equal(state.maxInFlight, 1, `同一会话必须串行，实际并发 ${state.maxInFlight}`)
})

console.log(`\n${passed}/${passed + failures.length} 项通过`)
if (failures.length > 0) {
  for (const failure of failures) console.log(`  FAILED ${failure}`)
  process.exit(1)
}