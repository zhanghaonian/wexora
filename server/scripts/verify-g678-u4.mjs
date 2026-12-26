/**
 * 验证：U-4（四个过程投影帧）、G-8（subagent spawn/fork/send_message/list_agents）、
 * G-6（投影注册表 + 逐 key opt-out + 落盘 + 会话级可见性）、G-7（跨会话全文检索 + 分页）。
 *
 * 用法：npm run build:server && node server/scripts/verify-g678-u4.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-g678-u4-'))
process.env.WEXORA_SERVER_DATA = path.join(TMP, 'data')
fs.mkdirSync(process.env.WEXORA_SERVER_DATA, { recursive: true })

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const { SessionService } = await load('services/sessions.js')
const { eventBus } = await load('services/events.js')
const { SessionProjectionRegistry, sessionProjections } = await load('services/sessionProjections.js')
const { subagentModelToolDefinitions } = await load('tools/subagentTools.js')
const { TOOL_PERMISSIONS, runWithAccessModeSession, setPlanMode, setAgentDepth } = await load('services/toolPermissions.js')

let pass = 0
const failures = []
async function test(name, fn) {
  try {
    await fn()
    pass += 1
    console.log('PASS  ' + name)
  } catch (error) {
    failures.push(name + ': ' + (error instanceof Error ? error.message : String(error)))
    console.log('FAIL  ' + name + ' — ' + (error instanceof Error ? error.stack ?? error.message : String(error)))
  }
}

// ------------------------------------------------------------------ U-4

await test('U-4 turn 收尾推送 sessionStats / tokenUsage / contextPressure / contextBreakdown 四投影且结构符合官方类型', async () => {
  const sessions = new SessionService()
  const { sessionId } = sessions.create({ title: 'U-4 session', cwd: TMP })
  const record = sessions.records.find((r) => r.sessionId === sessionId)
  record.tokenUsage = { uncachedInputTokens: 800, cacheReadTokens: 150, cacheWriteTokens: 50, outputTokens: 200 }
  record.seq += 1

  const received = []
  const unsubscribe = eventBus.subscribe('mux', (frame) => {
    if (frame.method === 'session/projection' && frame.payload?.sessionId === sessionId) received.push(frame.payload)
  })
  try {
    sessions.publishUsageProjections(record, {
      system: 'system prompt',
      tools: [{ name: 'read_file', description: 'read', inputSchema: { type: 'object' } }],
      modelMs: 1200,
      toolMs: 350,
      stepCount: 2,
      model: 'deepseek-chat',
      provider: 'deepseek',
    })
  } finally {
    unsubscribe()
  }

  const keys = new Set(received.map((frame) => frame.key))
  for (const key of ['sessionStats', 'tokenUsage', 'contextPressure', 'contextBreakdown']) {
    assert.ok(keys.has(key), '缺少投影帧 ' + key + '，实际收到：' + [...keys].join(','))
  }
  const stats = received.find((f) => f.key === 'sessionStats').value
  for (const field of ['turns', 'steps', 'llmMs', 'toolMs', 'ttftMs', 'ttftSteps', 'decodeMs', 'decodeTokens']) {
    assert.equal(typeof stats[field], 'number', 'sessionStats.' + field + ' 应为数字')
  }
  const usage = received.find((f) => f.key === 'tokenUsage').value
  assert.equal(usage.uncachedInputTokens, 800)
  assert.equal(usage.cacheReadTokens, 150)
  assert.equal(usage.cacheWriteTokens, 50)
  assert.equal(usage.outputTokens, 200)
  const pressure = received.find((f) => f.key === 'contextPressure').value
  assert.ok(typeof pressure.projectedTokens === 'number' && pressure.contextWindow > 0)
  const breakdown = received.find((f) => f.key === 'contextBreakdown').value
  assert.ok(breakdown.systemTokens >= 0 && breakdown.toolsTokens >= 0 && breakdown.messageTokens >= 0)
  for (const frame of received) assert.equal(typeof frame.seq, 'number')

  // 尾页投影块也包含 4 个 key，且 projectionKeys 过滤生效（G-6 逐 key opt-out）
  const h = sessions.history(sessionId, { limit: 5 })
  assert.ok(h.projections?.values?.sessionStats && h.projections?.values?.tokenUsage)
  const filtered = sessions.history(sessionId, { limit: 5, projectionKeys: ['tokenUsage'] })
  assert.deepEqual(Object.keys(filtered.projections.values), ['tokenUsage'])
})

// ------------------------------------------------------------------ G-8

await test('G-8 subagent spawn / fork 上下文前缀 / planMode 继承 / 深度与权限表', async () => {
  const sessions = new SessionService()
  const { sessionId: parentId } = sessions.create({ title: 'parent', cwd: TMP })
  const parentRecord = sessions.records.find((r) => r.sessionId === parentId)
  parentRecord.messages.push(
    { role: 'user', content: '背景：我们要重构计费模块' },
    { role: 'assistant', content: '已完成方案设计 v1', tool_calls: [{ id: 'call_1' }] },
    { role: 'user', content: '开放轮次未完成的消息' },
  )
  // forkContextOf 只取 record.messages 文本，绝不返回 tool_calls 对象
  const forkText = sessions.forkContextOf(parentId, 24_000)
  assert.match(forkText, /已完成方案设计 v1/)
  assert.ok(!forkText.includes('call_1'))
  setPlanMode(parentId, true)
  setAgentDepth(parentId, 0)

  const calls = []
  const sent = []
  const stubSubagents = {
    async runAndWait(parent, prompt, opts) {
      calls.push({ parent, prompt, opts })
      return {
        childSessionId: opts.childSessionId,
        text: '子任务完成结果',
        status: 'completed',
        tokens: 42,
        cost: 0.002,
      }
    },
    send(parent, target, content) {
      if (target !== 'child-owned') throw Object.assign(new Error('not a descendant'), { code: 'subagent-not-descendant' })
      sent.push({ parent, target, content })
      return { messageId: 'msg-1' }
    },
    listDescendants() {
      return { entries: [{ childSessionId: 'child-owned', parentSessionId: parentId, depth: 1, label: 'fork', status: 'running', mode: 'continuable', hasChildren: false }] }
    },
  }
  const stubSessions = Object.assign(Object.create(Object.getPrototypeOf(sessions)), Object.getOwnPropertyDescriptors(sessions))
  // 直接用原型委托到 sessions 实例
  const sessionFacade = new Proxy(sessions, { get: (t, k) => typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
  void stubSessions
  const defs = subagentModelToolDefinitions({ subagents: stubSubagents, sessions: sessionFacade, maxDepth: () => 2 })
  const byName = new Map(defs.map((d) => [d.name, d]))
  assert.ok(byName.has('subagent') && byName.has('send_message') && byName.has('list_agents'))

  await runWithAccessModeSession(parentId, async () => {
    const fork = byName.get('subagent')
    const res = await fork.run({ prompt: '继续实现计费逻辑', mode: 'fork', maxCostUsd: 0.5 })
    assert.equal(res.isError, undefined)
    assert.equal(calls[0].opts.planMode, true)
    assert.match(calls[0].opts.context, /已完成方案设计 v1/)
    assert.equal(calls[0].opts.maxCostUsd, 0.5)
    assert.equal(calls[0].opts.depth, 1)

    // 后台 spawn 立即返回预分配 childSessionId
    const bg = await fork.run({ prompt: '后台跑测试', mode: 'spawn', background: true })
    assert.ok(bg.output.childSessionId && bg.output.background === true)

    // send_message 与 list_agents
    const sm = byName.get('send_message')
    const sRes = await sm.run({ agent: 'child-owned', content: '补充约束' })
    assert.equal(sRes.isError, undefined)
    assert.equal(sent[0].content, '补充约束')
    const sForbidden = await sm.run({ agent: 'someone-else-child', content: 'hack' })
    assert.equal(sForbidden.isError, true)
    const la = await byName.get('list_agents').run({})
    assert.equal(la.output.entries.length, 1)
    assert.equal(la.output.entries[0].tokens >= 0, true)

    // 深度上限拒绝
    setAgentDepth(parentId, 2)
    const blocked = await fork.run({ prompt: '再派一层', mode: 'spawn' })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.error.code, 'TASK_DEPTH_LIMIT')
  })
  assert.ok(TOOL_PERMISSIONS.subagent && TOOL_PERMISSIONS.send_message && TOOL_PERMISSIONS.list_agents)
})

// ------------------------------------------------------------------ G-6

await test('G-6 注册表：纯 fold、逐 key opt-out、会话级 key 可见性、落盘重启认领与 todos 迁移', () => {
  const reg = new SessionProjectionRegistry()
  const unitDef = {
    stateVersion: 1,
    fold: (state, event) => (state ?? 0) + (event.type === 'inc' ? Number(event.data.n ?? 0) : 0),
    view: (state) => ({ count: state }),
  }
  reg.register('counter-g6', unitDef)
  const frames = []
  const unsub = eventBus.subscribe('mux', (f) => {
    if (f.method === 'session/projection') frames.push(f.payload)
  })
  try {
    reg.apply('sess-g6-1', 'counter-g6', { type: 'inc', data: { n: 3 }, seq: 1 })
    reg.apply('sess-g6-1', 'counter-g6', { type: 'inc', data: { n: 4 }, seq: 2 })
    assert.deepEqual(reg.snapshotFor('sess-g6-1'), { 'counter-g6': { count: 7 } })
    assert.ok(reg.visibleKeysForSession('sess-g6-1').includes('counter-g6'))
    // 会话级可见性：s2 没用过 counter，因此 s2 的可见 key 列表里没有 counter
    assert.ok(!reg.visibleKeysForSession('sess-g6-2').includes('counter-g6'))
    assert.deepEqual(reg.snapshotFor('sess-g6-2'), {})

    // 逐 key opt-out：退订 counter-g6 后不再发它的帧
    reg.setSubscribedKeys(['goal'])
    const beforeCount = frames.filter((f) => f.key === 'counter-g6').length
    reg.apply('sess-g6-1', 'counter-g6', { type: 'inc', data: { n: 1 }, seq: 3 })
    const afterCount = frames.filter((f) => f.key === 'counter-g6').length
    assert.equal(afterCount, beforeCount, 'opt-out 后不应再发 counter 帧')
    reg.setSubscribedKeys(null)
    reg.flush()
  } finally {
    unsub()
  }

  // 模拟重启：新实例先 load（自定义单元尚未 register）→ register 时认领落盘 cell
  const restarted = new SessionProjectionRegistry()
  restarted.register('counter-g6', {
    stateVersion: 1,
    fold: (s, e) => (s ?? 0) + (e.type === 'inc' ? Number(e.data.n ?? 0) : 0),
    view: (s) => ({ count: s }),
  })
  assert.deepEqual(restarted.snapshotFor('sess-g6-1')['counter-g6'], { count: 8 }, '重启后应从落盘恢复 fold 状态 count=8，而非重放日志')

  // 既有 todos 域迁移后写穿注册表
  const { todoService } = { todoService: null }
  void todoService
  sessionProjections.publishExternal('todos', 'sess-migrated', [{ content: 'x', status: 'pending' }], 1)
  assert.ok(sessionProjections.snapshotFor('sess-migrated')['todos'])
})

// ------------------------------------------------------------------ G-7

await test('G-7 跨会话全文检索（含工具结果、中文短语、FTS 语法当数据、分页、重启保持、scope=title）', async () => {
  const dataDir = process.env.WEXORA_SERVER_DATA
  const sessions = new SessionService()
  const ids = []
  for (let i = 0; i < 25; i += 1) {
    const { sessionId } = sessions.create({ title: '检索目标会话 ' + i, cwd: TMP })
    const rec = sessions.records.find((r) => r.sessionId === sessionId)
    rec.messages.push({ role: 'tool', content: `工具输出 ERR_CODE_7741 量子压缩器运行正常 #${i}` })
    rec.updatedAt = 10_000 + i
    ids.push(sessionId)
  }
  const { sessionId: titleOnly } = sessions.create({ title: '标题专属词独角兽xyz', cwd: TMP })
  for (const rec of sessions.records) sessions.dirty.add(rec.sessionId)
  sessions.persist()
  sessions.rebuildSearchIndex()

  // 分页翻全 25 条
  const seen = new Set()
  let cursor
  let page = 0
  let hasMore = true
  while (hasMore) {
    const res = sessions.search('ERR_CODE_7741', { limit: 10, cursor })
    assert.equal(res.items.every((it) => Array.from(it.snippet).length <= 240 && typeof it.title === 'string' && typeof it.offset === 'number'), true)
    for (const it of res.items) {
      assert.ok(!seen.has(it.sessionId), '分页不应重复返回同一会话')
      seen.add(it.sessionId)
    }
    hasMore = res.hasMore
    cursor = res.nextCursor
    if (hasMore) assert.ok(typeof cursor === 'string' && cursor.length > 0)
    page += 1
    assert.ok(page <= 5, '分页不应死循环')
  }
  assert.equal(seen.size, 25)
  assert.equal(page, 3)

  // scope='title' 只匹配标题
  assert.equal(sessions.search('标题专属词独角兽xyz', { scope: 'title' }).items.length, 1)
  assert.equal(sessions.search('标题专属词独角兽xyz', { scope: 'title' }).items[0].sessionId, titleOnly)
  assert.equal(sessions.search('ERR_CODE_7741', { scope: 'title' }).items.length, 0)

  // FTS5 语法字符当普通数据处理（不抛错、不执行 OR/* 语法）
  const literal = sessions.search('"量子压缩器" OR *')
  assert.ok(literal && Array.isArray(literal.items))
  assert.equal(sessions.search('量子压缩器').hasMore, true)

  // 模拟重启（同 dataDir 新实例）：索引落盘 / 增量同步后结果一致
  process.env.WEXORA_SERVER_DATA = dataDir
  const reopened = new SessionService()
  assert.equal(reopened.search('ERR_CODE_7741').items.length >= 10, true)
  // 删除会话后索引同步清理
  const deletedId = ids[0]
  reopened.remove(deletedId)
  const afterDelete = reopened.search('ERR_CODE_7741', { limit: 50 })
  assert.ok(!afterDelete.items.some((it) => it.sessionId === deletedId))
  assert.equal(reopened.rebuildSearchIndex().indexed > 0, true)
})

console.log(`\n${pass} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
process.exit(0)
