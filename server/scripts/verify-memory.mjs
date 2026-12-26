/**
 * 技能 + 记忆/知识 后端端到端验证。
 *
 * 三段：
 *   1. **技能**：命中注入、排序（priority → hit_count → last_used_at）、
 *      allowed-tools 交集约束、本地 SKILL.md 扫描的缓存失效 / 坏文件诊断 /
 *      多工作区隔离。
 *   2. **记忆**：读写 / 作用域隔离 / 关键词检索 / 预算裁剪 / 会话态 pinned /
 *      提示片段注入。
 *   3. **会话装配**：验证 `skillsPrompt` + 新增的 `memoryPrompt` 两个回调
 *      拼进系统提示的顺序，以及工具面按命中技能的 allowed_tools 收缩。
 *   4. **RPC**：`memory.*` 的方法注册与返回形状。
 *   5. **真后端**（可选）：传 baseUrl 就顺手验 HTTP 一段。
 *
 * 用法：
 *   node server/scripts/verify-memory.mjs            # 进程内
 *   node server/scripts/verify-memory.mjs http://127.0.0.1:8000
 *
 * 跑之前先编译：`npm run build`（脚本读的是 server/dist）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 每个用例一套独立的数据目录 + 服务实例：SkillService / MemoryService /
// SessionService 都在构造时同步读 data/*.json，共用会互相看到对方的数据。
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-memory-verify-'))
let caseSeq = 0

const loadModule = (name) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', name)))

async function newCase() {
  caseSeq += 1
  const dir = path.join(TMP_ROOT, `case-${caseSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  process.env.WEXORA_SERVER_DATA = dir
  const [{ SkillService }, { MemoryService }, { SessionService }] = await Promise.all([
    loadModule('services/skills.js'),
    loadModule('services/memory.js'),
    loadModule('services/sessions.js'),
  ])
  return { dir, skills: new SkillService(), memory: new MemoryService(), SessionService }
}

const { dispatch, hasMethod } = await loadModule('rpc/router.js')
const { registerMemoryMethods } = await loadModule('methods/memory.js')
const { filterTools } = await loadModule('services/memory.js')

let passed = 0
const failures = []
const test = (name, fn) => {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`PASS  ${name}`)
    })
    .catch((error) => {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      console.log(`FAIL  ${name}  — ${error instanceof Error ? error.message : String(error)}`)
    })
}

// ============================================================ 技能

await test('技能：触发词命中 + 注入系统提示', async () => {
  const { skills } = await newCase()
  skills.create({ name: '周报', triggers: ['周报'], instruction: '按步骤汇总本周提交' })
  const prompt = skills.buildPrompt('帮我写周报')
  assert.ok(prompt.includes('技能：周报'), '应包含命中技能')
  // P6-09 渐进式披露：系统提示只放摘要，正文通过 skill 工具（skills.load）按需加载。
  assert.ok(!prompt.includes('按步骤汇总本周提交'), '摘要模式不直接内联技能正文')
  assert.ok(skills.load('周报').content.includes('按步骤汇总本周提交'), '技能正文可按需加载')
  // P1-13：未命中触发词时注入紧凑技能目录（不展开具体技能块），让模型知道可用技能。
  const catalog = skills.buildPrompt('今天天气如何')
  assert.ok(catalog.includes('# 可用技能目录') && !catalog.includes('## 技能：周报'), '未命中时给紧凑目录而非空串或展开正文')
})

await test('技能：排序按 priority → hit_count → last_used_at', async () => {
  const { skills } = await newCase()
  skills.create({ name: '高优先', triggers: ['排序测试'], priority: 9 })
  const a = skills.create({ name: '常用A', triggers: ['排序测试'], priority: 1 })
  skills.create({ name: '常用B', triggers: ['排序测试'], priority: 1 })
  assert.equal(skills.list()[0].name, '高优先', 'priority 最高先出')
  for (let index = 0; index < 3; index += 1) skills.load(a.id)
  const names = skills.list().filter((s) => s.triggers.includes('排序测试')).map((s) => s.name)
  assert.equal(names[0], '高优先')
  assert.ok(names.indexOf('常用A') < names.indexOf('常用B'), 'hit_count 高的排前面')
  const loaded = skills.load('常用A')
  assert.equal(loaded.hit_count, 4, '显式调用会刷新命中统计')
})

await test('技能：allowed-tools 约束取交集，任一技能没写则不约束', async () => {
  const { skills } = await newCase()
  skills.create({ name: '只读', triggers: ['约束测试'], allowed_tools: ['read_file', 'search_text'] })
  skills.create({ name: '只写', triggers: ['约束测试'], allowed_tools: ['read_file', 'write_file'] })
  const constraint = skills.allowedToolsFor('约束测试')
  assert.equal(constraint.constrained, true)
  assert.deepEqual(constraint.allowed, ['read_file'], '交集只剩 read_file')

  const open = await newCase()
  open.skills.create({ name: '不约束', triggers: ['约束测试'], allowed_tools: ['read_file'] })
  open.skills.create({ name: '没写', triggers: ['约束测试'] })
  assert.equal(open.skills.allowedToolsFor('约束测试').constrained, false, '任一技能没写就不约束')

  const empty = await newCase()
  assert.equal(empty.skills.allowedToolsFor('约束测试').constrained, false)
})

await test('技能：本地 SKILL.md 扫描 + 改文件后缓存失效', async () => {
  const { skills } = await newCase()
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ws-'))
  const dir = path.join(workspace, '.alpha', 'skills', 'deploy')
  fs.mkdirSync(dir, { recursive: true })
  const skillFile = path.join(dir, 'SKILL.md')
  fs.writeFileSync(skillFile, `---\nname: 发布流程\ndescription: 上线步骤\ntriggers: [发布, 上线]\nallowed-tools: [read_file]\npriority: 5\n---\n## 步骤\n1. 跑测试\n`, 'utf8')

  const first = skills.scanWorkspace(workspace)
  assert.equal(first.length, 1)
  assert.equal(first[0].name, '发布流程')
  assert.equal(first[0].source, 'local')
  assert.equal(first[0].editable, false)

  // 同指纹不应重读（内容不变）。
  const again = skills.scanWorkspace(workspace)
  assert.equal(again[0].instruction, first[0].instruction)

  // 改内容 → 必须失效（mtime + size 双保险，同毫秒改也兜得住）。
  fs.writeFileSync(skillFile, `---\nname: 发布流程\ndescription: 上线步骤\ntriggers: [发布, 上线]\nallowed-tools: [read_file, write_file]\n---\n## 步骤\n1. 跑测试\n2. 灰度\n3. 全量\n`, 'utf8')
  const third = skills.scanWorkspace(workspace)
  assert.ok(third[0].instruction.includes('灰度'), '改文件后应读到新内容')
  assert.deepEqual(third[0].allowed_tools, ['read_file', 'write_file'])

  // 删掉技能目录 → 缓存桶清空。
  fs.rmSync(path.join(workspace, '.alpha'), { recursive: true, force: true })
  assert.equal(skills.scanWorkspace(workspace).length, 0)
})

await test('技能：坏 SKILL.md 被跳过并记诊断（不抛错）', async () => {
  const { skills } = await newCase()
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ws-'))
  for (const [slug, body] of [
    ['good', `---\nname: 好技能\n---\n正文\n`],
    ['bad', `---\nname: 坏技能\n`], // 没闭合
  ]) {
    const dir = path.join(workspace, '.alpha', 'skills', slug)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8')
  }
  const scanned = skills.scanWorkspace(workspace)
  assert.equal(scanned.length, 1)
  assert.equal(scanned[0].name, '好技能')
  const { errors } = skills.scanDiagnostics()
  assert.equal(errors.length, 1)
  assert.ok(errors[0].path.endsWith(path.join('bad', 'SKILL.md')))
})

await test('技能：两个工作区的缓存互不污染', async () => {
  const { skills } = await newCase()
  const roots = {}
  for (const [key, name] of [['a', '甲技能'], ['b', '乙技能']]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `wexora-ws-${key}-`))
    const dir = path.join(root, '.alpha', 'skills', 'only')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n正文\n`, 'utf8')
    roots[key] = root
  }
  assert.deepEqual(skills.scanWorkspace(roots.a).map((s) => s.name), ['甲技能'])
  assert.deepEqual(skills.scanWorkspace(roots.b).map((s) => s.name), ['乙技能'])
  assert.deepEqual(skills.scanWorkspace(roots.a).map((s) => s.name), ['甲技能'])
})

// ============================================================ 记忆

await test('记忆：写入 / 读取 / 列表 / 改 / 删', async () => {
  const { memory } = await newCase()
  const fact = memory.remember({ text: '用户偏好中文回复', scope: 'global', tags: ['偏好'], source: 'user' })
  assert.ok(fact.id.startsWith('mem-'))
  assert.equal(memory.get(fact.id).text, '用户偏好中文回复')
  assert.equal(memory.list('global').total, 1)
  memory.update(fact.id, { tags: ['偏好', '语言'], weight: 2 })
  assert.deepEqual(memory.get(fact.id).tags, ['偏好', '语言'])
  memory.forget(fact.id)
  assert.equal(memory.list('global').total, 0)
  assert.throws(() => memory.get(fact.id), /not found/)
})

await test('记忆：作用域隔离（global / workspace / session）', async () => {
  const { memory } = await newCase()
  memory.remember({ text: '全局事实', scope: 'global' })
  memory.remember({ text: '甲工作区事实', scope: 'workspace', scopeId: 'ws-a' })
  memory.remember({ text: '乙工作区事实', scope: 'workspace', scopeId: 'ws-b' })

  const all = memory.retrieve({ workspaceId: 'ws-a' })
  assert.ok(all.facts.some((f) => f.text === '全局事实'), 'global 恒在')
  assert.ok(all.facts.some((f) => f.text === '甲工作区事实'))
  assert.ok(!all.facts.some((f) => f.text === '乙工作区事实'), '别的工作区不应出现')

  const onlyGlobal = memory.retrieve({ workspaceId: 'ws-a', globalOnly: true })
  assert.ok(onlyGlobal.facts.every((f) => f.scope === 'global'))
})

await test('记忆：关键词检索 + 来源标注 + 不可信来源标注', async () => {
  const { memory } = await newCase()
  memory.remember({ text: '部署前必须跑 npm test 与灰度发布', scope: 'global', source: 'runbook', tags: ['部署'] })
  memory.remember({ text: '部署页说重启前先备份配置', scope: 'global', source: 'web', untrusted: true })
  memory.remember({ text: 'unrelated note about keyboard shortcuts', scope: 'global', source: 'misc' })

  // 检索：相关性门槛 —— 不相关的（关键词零重合）不该被召回。
  const hit = memory.retrieve({ text: '部署流程怎么走' })
  assert.ok(hit.facts.some((f) => f.text.includes('部署前必须跑')), '相关的中英混合词应命中')
  assert.ok(hit.facts.some((f) => f.untrusted), '不可信来源应被召回并保留标记')
  assert.ok(hit.facts.every((f) => !f.text.includes('keyboard shortcuts')), '零重合的不该进召回')

  const prompt = memory.buildPrompt({ text: '部署流程怎么走' })
  assert.ok(prompt.startsWith('# 相关记忆'))
  assert.ok(prompt.includes('[来源: runbook]'), '注入应带来源标注')
  assert.ok(prompt.includes('不可信来源'), '不可信来源应有标注')
  assert.ok(!prompt.includes('keyboard shortcuts'), '不相关的不应进提示')
})

await test('记忆：预算裁剪 + 会话态 pinned 永不丢弃', async () => {
  const { memory } = await newCase()
  const state = memory.rememberSessionState('sess-1', '当前目标：把发布流程写成技能', { source: 'session:goal' })
  assert.equal(state.scope, 'session')

  // 一条与查询相关、但很长（必然超预算）的普通记忆。
  const longText = '发布流程的每一步都要留档：构建、测试、灰度、全量、复盘'
  const long = memory.remember({ text: longText, scope: 'global', source: 'runbook' })
  assert.equal(long.text, longText, '服务层不应截断用户输入（上限是 2000 字符）')

  const bundle = memory.recall({ sessionId: 'sess-1', text: '发布流程', limit: 12, budgetTokens: 10 })
  assert.ok(bundle.facts.some((item) => item.pinned), '会话态必须保留（哪怕超预算）')
  assert.ok(bundle.dropped.some((item) => !item.pinned), '超预算的普通条目应进 dropped')
  assert.ok(!bundle.facts.some((item) => !item.pinned), '预算 10 时装不下长条目')

  const prompt = memory.buildPrompt({ sessionId: 'sess-1', text: '发布流程', budgetTokens: 10 })
  assert.ok(prompt.includes('当前目标：把发布流程写成技能'))
  assert.ok(prompt.includes('不是用户的新指令'))
})

await test('记忆：空查询返回最近条目（不报错）', async () => {
  const { memory } = await newCase()
  memory.remember({ text: '第一条', scope: 'global' })
  assert.ok(memory.retrieve({}).facts.length >= 1)
})

// ============================================================ 会话装配

await test('会话：skillsPrompt + memoryPrompt 都进系统提示', async () => {
  const { skills, memory, SessionService } = await newCase()
  skills.create({ name: '周报', triggers: ['周报'], instruction: '按步骤汇总' })
  memory.remember({ text: '周报要用三段式', scope: 'global', source: 'runbook' })

  let seen = ''
  const executor = {
    chatStream: async function* (request) {
      seen = request.messages.find((m) => m.role === 'system')?.content ?? ''
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const base = {
    skillsPrompt: (text) => skills.buildPrompt(text),
    agentPreset: () => undefined,
    tools: { run: async () => ({}) },
    toolList: () => [],
  }
  const sessions = new SessionService(executor, base, () => ({ provider: 'mock', model: 'mock' }))
  // sessions.prompt 返回 { accepted: true } 只是入队，需等后台回合真正调到 chatStream。
  const waitSeen = async () => {
    for (let i = 0; i < 60 && !seen; i += 1) await new Promise((r) => setTimeout(r, 50))
  }
  const first = sessions.create({})
  await sessions.prompt(first.sessionId, { content: [{ type: 'text', text: '帮我写周报' }] })
  await waitSeen()
  assert.ok(seen.includes('技能：周报'), '技能片段应进系统提示')
  assert.equal(seen.includes('周报要用三段式'), false, '未接 memoryPrompt 时不应有记忆段')
  seen = ''

  // index.ts 的接线方式：enhancements 里多一个 memoryPrompt，
  // sessions.ts 把它拼在 skillsPrompt 之后（见交付说明）。
  const wired = new SessionService(executor, {
    ...base,
    memoryPrompt: (sessionId, text, workspaceId) => memory.buildPrompt({ sessionId, workspaceId, text, skillTags: ['周报'] }),
  }, () => ({ provider: 'mock', model: 'mock' }))
  const second = wired.create({})
  await wired.prompt(second.sessionId, { content: [{ type: 'text', text: '帮我写周报' }] })
  await waitSeen()
  assert.ok(seen.includes('技能：周报'), '技能片段应进系统提示')
  assert.ok(seen.includes('周报要用三段式'), '记忆片段应进系统提示')
  assert.ok(seen.indexOf('可用技能') < seen.indexOf('相关记忆'), '技能段应在记忆段之前')
})

await test('会话：工具面按命中技能的 allowed_tools 收缩', async () => {
  const { skills, memory } = await newCase()
  skills.create({ name: '只读排查', triggers: ['排查'], allowed_tools: ['read_file', 'search_text'] })
  const full = ['read_file', 'search_text', 'write_file'].map((name) => ({ name, description: name, inputSchema: {} }))
  const constraint = skills.allowedToolsFor('排查一下')
  const visible = filterTools(full, constraint)
  assert.deepEqual(visible.map((tool) => tool.name), ['read_file', 'search_text'])
  assert.equal(filterTools(full, undefined).length, 3, '无约束时原样返回')
  void memory
})

// ============================================================ RPC

await test('RPC：registerMemoryMethods 注册并可 dispatch', async () => {
  const { memory } = await newCase()
  const registered = registerMemoryMethods({ memory })
  for (const method of registered) assert.ok(hasMethod(method), `${method} 应已注册`)

  const rpc = (method, payload) => dispatch(method, payload)
  const remembered = await rpc('memory.remember', { text: '通过 RPC 记住的事', scope: 'global', tags: ['rpc'] })
  assert.equal(remembered.ok, true)
  assert.ok(remembered.value.item.id.startsWith('mem-'))
  assert.equal(remembered.value.item.createdAt > 0, true, '视图用 camelCase')

  const searched = await rpc('memory.search', { text: 'RPC 记住' })
  assert.equal(searched.ok, true)
  assert.ok(searched.value.items.length >= 1)
  assert.equal(typeof searched.value.tokens, 'number')

  const injected = await rpc('memory.prompt', { text: 'RPC 记住' })
  assert.equal(injected.ok, true)
  assert.equal(injected.value.injected, true)
  assert.ok(injected.value.prompt.includes('相关记忆'))

  const missing = await rpc('memory.get', { id: 'mem-does-not-exist' })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bad-request', '线上只能是 rpcErrorSchema 集合内的 code')
  assert.ok(Array.isArray(missing.error.details.issues))

  const bad = await rpc('memory.remember', { text: '  ' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'bad-request')
  assert.ok(Array.isArray(bad.error.details.issues))

  // 进程内（服务层）才用 memory-not-found，details 固定 { memoryId }。
  assert.throws(() => memory.get('mem-does-not-exist'), /not found/)
})

await test('RPC：memory.list 作用域入参', async () => {
  const { memory } = await newCase()
  registerMemoryMethods({ memory })
  memory.remember({ text: '甲', scope: 'workspace', scopeId: 'ws-a' })
  memory.remember({ text: '乙', scope: 'workspace', scopeId: 'ws-b' })
  const a = await dispatch('memory.list', { scope: 'workspace', scopeId: 'ws-a' })
  assert.equal(a.ok, true)
  assert.equal(a.value.items.length, 1)
  assert.equal(a.value.items[0].scopeId, 'ws-a')
  assert.equal((await dispatch('memory.list', { scope: 'nope' })).error.code, 'bad-request')
})

await test('RPC：memory.update / sessionState / resetStats / forget', async () => {
  const { memory } = await newCase()
  registerMemoryMethods({ memory })
  const created = await dispatch('memory.remember', { text: '待删' })
  const id = created.value.item.id
  const updated = await dispatch('memory.update', { id, tags: ['改过了'], weight: 3 })
  assert.deepEqual(updated.value.item.tags, ['改过了'])
  assert.equal(updated.value.item.weight, 3)
  const state = await dispatch('memory.sessionState', { sessionId: 's1', text: '当前目标' })
  assert.equal(state.value.item.scope, 'session')
  const reset = await dispatch('memory.resetStats', {})
  assert.equal(reset.ok, true)
  assert.equal(typeof reset.value.reset, 'number')
  assert.equal((await dispatch('memory.forget', { id })).value.forgotten, true)
  assert.equal((await dispatch('memory.forget', { id })).value.forgotten, false, '重复删是幂等成功')
})

// ============================================================ 可选：真后端

const base = process.argv[2]
if (base) {
  await test('后端：HTTP 一段（skill.list / memory.list）', async () => {
    let seq = 0
    const call = async (method, payload) => {
      seq += 1
      const response = await fetch(`${base}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
      })
      return (await response.json()).result
    }
    assert.equal((await fetch(`${base}/api/health`).then((r) => r.json())).ok, true, '后端健康检查')
    const listed = await call('skill.list', {})
    assert.equal(listed.ok, true)
    assert.ok(Array.isArray(listed.value.skills))
    const memoryList = await call('memory.list', { scope: 'global' })
    assert.equal(memoryList.ok, true, '后端应已接线 memory.*（index.ts 调 registerMemoryMethods）')
    assert.ok(Array.isArray(memoryList.value.items))
  })
} else {
  console.log('\n（未提供 baseUrl，跳过真后端 HTTP 段）')
}

// ------------------------------------------------------------------

try {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true })
} catch {
  /* 临时目录删不掉不影响结论 */
}

console.log(`\n${passed} 项通过${failures.length > 0 ? `，${failures.length} 项失败` : ''}`)
if (failures.length > 0) {
  console.log('\n失败明细：')
  for (const item of failures) console.log(`  - ${item}`)
}
process.exit(failures.length === 0 ? 0 : 1)
