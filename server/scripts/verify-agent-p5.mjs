/**
 * P5 生产化与体验补全验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p5.mjs
 *
 * 覆盖：
 *   1. P5-1：编排器共享记忆 / 结构化产物 / 角色工具面 / 预算；
 *   2. P5-2：子智能体预算继承（token / 成本）与超限判定；
 *   3. P5-3：子智能体控制面接线（host + UI 源码静态检查）；
 *   4. P5-4：/api/health 深度探针（磁盘 / 插件 / 调度器 / 模型就绪）；
 *   5. P5-5：定时重试状态持久化与重启恢复；
 *   6. P5-6：工作流 checkpoint 摘要 / 失败落盘 / 并发 resume 守卫。
 *
 * 纯函数用 esbuild 在内存里打包 TS 源码；服务类从 dist 动态 import。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p5-agent-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')
fs.mkdirSync(process.env.WEXORA_SERVER_DATA, { recursive: true })

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

function loadTs(entry, resolveDir) {
  const result = esbuild.buildSync({
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-agent-p5-entry.ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['node:*'],
    target: 'node20',
    logLevel: 'silent',
    define: {
      'import.meta.url': JSON.stringify(
        pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href,
      ),
    },
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const moduleURL = (relative) => pathToFileURL(path.join(SERVER_ROOT, relative)).href
const servicesDir = path.join(SERVER_ROOT, 'src', 'services')

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

function enhancements() {
  return {
    toolList: () => [],
    agentPreset: () => undefined,
    skillsPrompt: () => '',
    memoryPrompt: () => '',
    botPrompt: () => '',
    routeSelection: ({ primary }) => primary,
    tools: { run: async () => ({ content: 'ok', isError: false }) },
  }
}

function fakeExecutor(outputTokens = 0) {
  return {
    async *chatStream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '子任务完成' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '子任务完成' } }
      if (outputTokens > 0) {
        yield { type: 'usage', usage: { output_tokens: outputTokens, input_tokens: 10 } }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // ------------------------------------------------------------------ P5-1
  const orch = await loadTs("export * from './orchestrator.ts';\n", servicesDir)
  {
    const parsed = orch.parseOrchestrationOutput(
      ['[memory] 用户偏好中文', '[artifact:plan] {"steps":["a","b"]}', '正文'].join('\n'),
      '研究员',
      1,
    )
    check(
      'P5-1 解析产物 / 记忆',
      parsed.memory.length === 1 &&
        parsed.memory[0] === '用户偏好中文' &&
        parsed.artifacts.length === 1 &&
        parsed.artifacts[0].name === 'plan' &&
        Array.isArray(parsed.artifacts[0].value.steps),
      JSON.stringify(parsed),
    )

    const seen = []
    const artifacts = []
    const result = await orch.runOrchestration({
      task: '写一个方案',
      roles: [
        { name: '研究员', prompt: '调研', tools: ['search'] },
        { name: '审查员', prompt: '审查' },
      ],
      maxRounds: 2,
      runner: async (input) => {
        seen.push({ role: input.role.name, memory: input.memory, tools: input.role.tools })
        if (input.role.name === '研究员') {
          return '[memory] 预算 100\n[artifact:outline] {"sections":2}'
        }
        return '审查通过\n[done]'
      },
      onArtifact: (artifact) => artifacts.push(artifact),
    })
    check(
      'P5-1 共享记忆进入下一轮',
      result.memory.includes('预算 100') &&
        seen.some((item) => item.role === '审查员' && item.memory.includes('预算 100')),
      JSON.stringify(seen),
    )
    check(
      'P5-1 结构化产物',
      result.artifacts.outline !== undefined &&
        result.artifacts.outline.sections === 2 &&
        artifacts.length === 1,
      JSON.stringify(result.artifacts),
    )
    check(
      'P5-1 角色工具面透传',
      seen[0]?.tools?.[0] === 'search' && seen[1]?.tools === undefined,
      JSON.stringify(seen.map((item) => item.tools)),
    )
    check(
      'P5-1 [done] 结束编排',
      result.status === 'finished' && result.rounds === 1 && result.steps.length === 2,
      `rounds=${result.rounds} steps=${result.steps.length}`,
    )

    let calls = 0
    const budgetResult = await orch.runOrchestration({
      task: '预算测试',
      roles: [
        { name: 'A', prompt: 'a' },
        { name: 'B', prompt: 'b' },
      ],
      maxRounds: 2,
      budget: { maxTokens: 100 },
      runner: async () => {
        calls += 1
        return { text: '继续', tokens: 60, cost: 0.01 }
      },
    })
    check(
      'P5-1 预算超限停止',
      budgetResult.status === 'failed' &&
        budgetResult.usage.exceeded === true &&
        budgetResult.usage.tokens === 120 &&
        calls === 2,
      JSON.stringify({ status: budgetResult.status, usage: budgetResult.usage, calls }),
    )
  }

  // ------------------------------------------------------------------ P5-2
  const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
  const { SubagentService } = await import(moduleURL('dist/services/subagents.js'))
  {
    const sessionService = new SessionService(fakeExecutor(100), enhancements())
    const { sessionId: parent } = sessionService.create({ title: 'p5-parent' })
    sessionService.setBudget(parent, 4321, 0.25)
    const subagents = new SubagentService(sessionService)
    const child = await subagents.runAndWait(parent, '继承预算', {
      selection: { provider: 'openai', model: 'gpt-4o' },
      timeoutMs: 5_000,
    })
    const inherited = sessionService.budget(child.childSessionId)
    check(
      'P5-2 子智能体继承父会话预算',
      inherited.budgetTokens === 4321 && inherited.budgetCost === 0.25,
      JSON.stringify(inherited),
    )
    check(
      // X-4：回合 token 必须按「输入 + 输出」计。fakeExecutor 发的是
      // input_tokens: 10 / output_tokens: 100，所以这里是 110；
      // 旧实现只累加 output，断言曾写成 100 —— 那是把缺陷当规格。
      'P5-2 运行结果回传预算（含输入 token）',
      child.budget?.tokens === 110 && child.budget.exceeded === false,
      JSON.stringify(child.budget),
    )

    const override = await subagents.runAndWait(parent, '覆盖预算', {
      selection: { provider: 'openai', model: 'gpt-4o' },
      timeoutMs: 5_000,
      maxTokens: 777,
      maxCostUsd: 0.5,
    })
    const overridden = sessionService.budget(override.childSessionId)
    check(
      'P5-2 显式配额覆盖继承',
      overridden.budgetTokens === 777 && overridden.budgetCost === 0.5,
      JSON.stringify(overridden),
    )

    const exceeded = await subagents.runAndWait(parent, '超限', {
      selection: { provider: 'openai', model: 'gpt-4o' },
      timeoutMs: 5_000,
      maxTokens: 10,
    })
    check(
      'P5-2 token 超限按失败返回',
      exceeded.status === 'error' && exceeded.budget?.exceeded === true,
      JSON.stringify({ status: exceeded.status, budget: exceeded.budget }),
    )

    const costExceeded = await subagents.runAndWait(parent, '成本超限', {
      selection: { provider: 'openai', model: 'gpt-4o' },
      timeoutMs: 5_000,
      maxCostUsd: 0.000001,
    })
    check(
      'P5-2 成本超限按失败返回',
      costExceeded.status === 'error' && costExceeded.budget?.exceeded === true,
      JSON.stringify({ status: costExceeded.status, budget: costExceeded.budget }),
    )

    const trace = subagents.trace(child.childSessionId)
    check(
      'P5-2 trace 带预算',
      trace.budget?.budgetTokens === 4321 && trace.cost >= 0,
      JSON.stringify({ budget: trace.budget, cost: trace.cost }),
    )
    subagents.dispose()
  }

  // ------------------------------------------------------------------ C-10 子智能体并发与配额
  {
    const timeline = []
    const activeByParent = new Map()
    let peakGlobal = 0
    let peakA = 0
    const slowExecutor = {
      async *chatStream(req) {
        const text = req.messages.map((m) => String(m.content)).join('\n')
        const tag = ['T1', 'T2', 'A1', 'A2', 'B1'].find((k) => text.includes(`TASK-${k}`)) ?? text.slice(-12)
        const parentKey = tag.startsWith('A') ? 'A' : tag.startsWith('B') ? 'B' : 'P'
        const cur = (activeByParent.get(parentKey) ?? 0) + 1
        activeByParent.set(parentKey, cur)
        const sumActive = [...activeByParent.values()].reduce((a, b) => a + b, 0)
        peakGlobal = Math.max(peakGlobal, sumActive)
        if (parentKey === 'A') peakA = Math.max(peakA, cur)
        timeline.push({ tag, phase: 'start', t: Date.now() })
        await sleep(160)
        timeline.push({ tag, phase: 'end', t: Date.now() })
        activeByParent.set(parentKey, Math.max(0, (activeByParent.get(parentKey) ?? 1) - 1))
        yield { type: 'text-delta', index: 0, text: `done-${tag}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const ss = new SessionService(slowExecutor, enhancements())
    const pA = ss.create({ title: 'parent-A' }).sessionId
    const pB = ss.create({ title: 'parent-B' }).sessionId
    const sub = new SubagentService(ss)
    sub.setMaxConcurrent(1)
    await Promise.all([
      sub.runAndWait(pA, 'TASK-T1', { selection: { provider: 'openai', model: 'gpt-4o' }, timeoutMs: 10_000 }),
      sub.runAndWait(pA, 'TASK-T2', { selection: { provider: 'openai', model: 'gpt-4o' }, timeoutMs: 10_000 }),
    ])
    const t1End = timeline.find((e) => e.tag === 'T1' && e.phase === 'end').t
    const t2Start = timeline.find((e) => e.tag === 'T2' && e.phase === 'start').t
    check('C-10 ① setMaxConcurrent(1) 后两个 runAndWait 串行（T2 startedAt >= T1 finishedAt）', t2Start >= t1End, JSON.stringify({ t1End, t2Start }))

    sub.setMaxConcurrent(2)
    sub.setParentMaxConcurrentResolver((pid) => (pid === pA ? 1 : undefined))
    await Promise.all([
      sub.runAndWait(pA, 'TASK-A1', { selection: { provider: 'openai', model: 'gpt-4o' }, timeoutMs: 10_000 }),
      sub.runAndWait(pA, 'TASK-A2', { selection: { provider: 'openai', model: 'gpt-4o' }, timeoutMs: 10_000 }),
      sub.runAndWait(pB, 'TASK-B1', { selection: { provider: 'openai', model: 'gpt-4o' }, timeoutMs: 10_000 }),
    ])
    check('C-10 ② 父会话 maxConcurrent:1 时 A 峰值 1 且全局仍允许 B 跑 1 个（峰值 2）', peakA === 1 && peakGlobal === 2, JSON.stringify({ peakA, peakGlobal }))
    sub.dispose()

    // ③ task / runAndWait maxCostUsd 配额超限返回 status:'error' 且 budget.exceeded === true
    const ssCost = new SessionService(fakeExecutor(500), enhancements())
    const pC = ssCost.create({ title: 'cost-parent' }).sessionId
    const subCost = new SubagentService(ssCost)
    const costLimit = await subCost.runAndWait(pC, 'TASK-COST', {
      selection: { provider: 'openai', model: 'gpt-4o' },
      timeoutMs: 10_000,
      maxCostUsd: 0.0001,
    })
    subCost.dispose()
    const indexSrc = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'index.ts'), 'utf8')
    check('C-10 ③ maxCostUsd=0.0001 返回 status:error 且 budget.exceeded=true',
      costLimit.status === 'error' && costLimit.budget?.exceeded === true, JSON.stringify(costLimit.budget))
    check('C-10 ③ task 工具 schema 暴露 maxCostUsd 并透传给 runAndWait',
      indexSrc.includes('maxCostUsd: args.maxCostUsd') && indexSrc.includes('子智能体成本配额（USD）'))
  }

  // ------------------------------------------------------------------ P5-3
  {
    const hostSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'features', 'agent', 'host.ts'), 'utf8')
    const tabSource = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'features', 'agent', 'tabs', 'SubagentsTab.tsx'),
      'utf8',
    )
    const localeSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'features', 'agent', 'locales.ts'), 'utf8')
    check(
      'P5-3 host 接线 descendants / send / report / usage',
      ['subagent.descendants', 'subagent.send', 'subagent.report', 'subagent.usage'].every((rpc) =>
        hostSource.includes(rpc),
      ),
    )
    check(
      'P5-3 UI 使用控制面',
      ['subagentDescendants', 'subagentUsage', 'subagentSend', 'subagentReport'].every((fn) =>
        tabSource.includes(fn),
      ),
    )
    check(
      'P5-3 中英文文案齐全',
      ['subagentUsage', 'subagentTree', 'subagentSend', 'subagentReport', 'workflowCheckpoint'].every(
        (key) => localeSource.includes(`'${key}'`),
      ),
    )
  }

  // ------------------------------------------------------------------ P5-4
  const { createServer } = await import(moduleURL('dist/server.js'))
  {
    const server = createServer({
      host: '127.0.0.1',
      port: 0,
      health: {
        version: 'p5-test',
        dependencies: () => ({ sessions: 1 }),
        probes: async () => ({
          disk: { ok: true, freeRatio: 0.5 },
          plugins: { ok: false, poor: ['bad-plugin'] },
          scheduler: { ok: true, overdue: 0 },
          model: { ok: true, provider: 'openai', model: 'gpt-4o', apiKeyConfigured: true },
        }),
      },
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const response = await fetch(`http://127.0.0.1:${address.port}/api/health`)
    const body = await response.json()
    await new Promise((resolve) => server.close(resolve))
    check(
      'P5-4 /api/health 合并深度探针',
      response.status === 200 &&
        body.probes?.disk?.freeRatio === 0.5 &&
        body.probes?.plugins?.poor?.[0] === 'bad-plugin' &&
        body.dependencies?.sessions === 1,
      JSON.stringify(body),
    )
    check('P5-4 探针失败标记 degraded', body.degraded === true, JSON.stringify({ degraded: body.degraded }))
  }

  // ------------------------------------------------------------------ P5-5
  const { SchedulerService } = await loadTs("export { SchedulerService } from './scheduler.ts';\n", servicesDir)
  {
    const failing = new SchedulerService({
      run: async () => {
        throw new Error('p5-boom')
      },
    })
    const schedule = failing.create({
      name: 'p5-persist',
      workflowId: 'wf-p5',
      intervalMs: 10_000,
      retryMax: 2,
      retryBackoffMs: [1_000, 2_000],
      disableAfterFailures: 5,
    })
    await failing.tick(Date.now() + 10_000)
    const first = failing.list().schedules.find((item) => item.id === schedule.id)
    check(
      'P5-5 失败状态落盘（nextAttempt / lastError）',
      first?.nextAttempt === 1 && first?.lastError === 'p5-boom' && typeof first?.lastFailureAt === 'number',
      JSON.stringify({ nextAttempt: first?.nextAttempt, lastError: first?.lastError }),
    )

    // 新实例 = 进程重启：从同一数据目录恢复。
    const restarted = new SchedulerService({ run: async () => ({ ok: true }) })
    const recovered = restarted.list().schedules.find((item) => item.id === schedule.id)
    check(
      'P5-5 重启恢复重试链',
      recovered?.nextAttempt === 1 && recovered?.consecutiveFailures === 0 && recovered?.recoveredAt !== undefined,
      JSON.stringify({
        nextAttempt: recovered?.nextAttempt,
        consecutiveFailures: recovered?.consecutiveFailures,
        recoveredAt: recovered?.recoveredAt,
      }),
    )
    const status = restarted.status()
    check(
      'P5-5 status() 摘要',
      status.total >= 1 && status.retrying >= 1 && status.lastFailure?.error === 'p5-boom',
      JSON.stringify(status),
    )
    restarted.remove(schedule.id)

    // 连续失败计数也要跨重启保留。
    const failing2 = new SchedulerService({
      run: async () => {
        throw new Error('p5-final')
      },
    })
    const finalSchedule = failing2.create({
      name: 'p5-final',
      workflowId: 'wf-p5-final',
      intervalMs: 10_000,
      disableAfterFailures: 3,
    })
    await failing2.tick(Date.now() + 10_000)
    const restarted2 = new SchedulerService({ run: async () => ({ ok: true }) })
    const recovered2 = restarted2.list().schedules.find((item) => item.id === finalSchedule.id)
    check(
      'P5-5 连续失败计数跨重启保留',
      recovered2?.consecutiveFailures === 1 && recovered2?.lastError === 'p5-final',
      JSON.stringify({ consecutiveFailures: recovered2?.consecutiveFailures, lastError: recovered2?.lastError }),
    )
    restarted2.remove(finalSchedule.id)
  }

  // ------------------------------------------------------------------ P5-6
  const { WorkflowService } = await import(moduleURL('dist/services/workflows.js'))
  {
    const tools = { run: async () => ({ output: 'ok' }) }
    let failB = true
    const llm = {
      async chat(messages) {
        const text = messages.map((item) => String(item.content ?? '')).join('\n')
        if (failB && text.includes('boom')) throw new Error('node-boom')
        return 'ok'
      },
    }
    const service = new WorkflowService({ tools, llm })
    service.save(
      {
        id: 'p5-checkpoint',
        name: '检查点测试',
        version: '1',
        description: '',
        tags: [],
        inputs: [],
        nodes: [
          { id: 'a', type: 'llm', prompt: 'first', system: '' },
          { id: 'b', type: 'llm', prompt: 'boom', system: '', depends_on: ['a'] },
        ],
        outputs: ['b'],
      },
      true,
    )
    const run = await service.run('p5-checkpoint', {}, '')
    check('P5-6 失败运行落 checkpoint', run.status === 'failed' && run.checkpoint?.savedAt > 0, JSON.stringify({ status: run.status, checkpoint: run.checkpoint }))

    const summary = service.checkpoint(run.runId)
    check(
      'P5-6 checkpoint 摘要',
      summary.completed.includes('a') && summary.failed.includes('b') && summary.total === 2,
      JSON.stringify(summary),
    )

    failB = false
    const resumed = await service.resume(run.runId)
    check(
      'P5-6 从 checkpoint 继续',
      resumed.status === 'finished' && resumed.nodes.b?.output === 'ok',
      JSON.stringify({ status: resumed.status, nodes: resumed.nodes }),
    )

    // 并发 resume 守卫：运行中的 run 不能重复继续。
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const slowService = new WorkflowService({
      tools,
      llm: {
        async chat(messages) {
          const text = messages.map((item) => String(item.content ?? '')).join('\n')
          if (text.includes('slow')) await gate
          return 'ok'
        },
      },
    })
    slowService.save(
      {
        id: 'p5-slow',
        name: '慢运行',
        version: '1',
        description: '',
        tags: [],
        inputs: [],
        nodes: [{ id: 'slow', type: 'llm', prompt: 'slow', system: '' }],
        outputs: ['slow'],
      },
      true,
    )
    const pending = slowService.run('p5-slow', {}, '')
    for (let i = 0; i < 50; i += 1) {
      if (slowService.listRuns().runs.some((item) => item.status === 'running')) break
      await sleep(20)
    }
    const running = slowService.listRuns().runs.find((item) => item.status === 'running')
    let guardThrew = false
    try {
      await slowService.resume(running.runId)
    } catch {
      guardThrew = true
    }
    release()
    await pending
    check('P5-6 运行中禁止重复 resume', guardThrew, JSON.stringify(running))
  }
} catch (error) {
  console.error(error)
  process.exit(2)
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)