/**
 * P4 多智能体编排与生产化验证。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p4.mjs
 *
 * 覆盖：
 *   1. P4-3：定时任务重试状态机（退避 / 最终失败回调 / 自动停用 / 成功清零）；
 *   2. P4-5：子智能体控制面（listDescendants / send / report / 跨父拒绝）；
 *   3. P4-7：能力交集 + 模板 CRUD + 预设引用校验；
 *   4. P4-11：子智能体可观测性（trace 成本 / 耗时 / 状态，usage 聚合）；
 *   5. P4-14：编排器回调 / 单角色重试 / [done]；
 *   6. P4-15：/api/health 的 live / ready / 版本 / 依赖；
 *   7. P4-16：预设组合运行时（模板 / 工作流 / MCP / 技能 / 并发）；
 *   8. P4-1：工作流 subagent 节点执行。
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p4-agent-'))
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
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-agent-p4-entry.ts' },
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

try {
  // ------------------------------------------------------------------ P4-3
  const { SchedulerService } = await loadTs(
    "export { SchedulerService } from './scheduler.ts';\n",
    servicesDir,
  )
  {
    const failures = []
    let calls = 0
    const scheduler = new SchedulerService({
      run: async () => {
        calls += 1
        throw new Error('boom')
      },
    })
    scheduler.setFailureHandler((failure) => failures.push(failure))

    const retrySchedule = scheduler.create({
      name: 'retry',
      workflowId: 'wf-retry',
      intervalMs: 10_000,
      retryMax: 2,
      retryBackoffMs: [1_000, 2_000],
    })
    await scheduler.runNow(retrySchedule.id)
    check(
      'P4-3 首次失败回调（attempt=1, final=false）',
      failures.length === 1 && failures[0].attempt === 1 && failures[0].final === false,
      JSON.stringify(failures[0]),
    )
    const afterFirst = scheduler.list().schedules.find((item) => item.id === retrySchedule.id)
    check(
      'P4-3 安排第一次退避（nextAttempt=1）',
      afterFirst?.nextAttempt === 1 && afterFirst.nextRunAt > Date.now(),
      JSON.stringify({ nextAttempt: afterFirst?.nextAttempt, nextRunAt: afterFirst?.nextRunAt }),
    )
    await scheduler.tick(afterFirst.nextRunAt + 1)
    check(
      'P4-3 第二次重试（attempt=2, final=false）',
      failures.length === 2 && failures[1].attempt === 2 && failures[1].final === false,
      JSON.stringify(failures[1]),
    )
    const afterSecond = scheduler.list().schedules.find((item) => item.id === retrySchedule.id)
    check(
      'P4-3 安排第二次退避（nextAttempt=2）',
      afterSecond?.nextAttempt === 2,
      JSON.stringify({ nextAttempt: afterSecond?.nextAttempt }),
    )
    await scheduler.tick(afterSecond.nextRunAt + 1)
    check(
      'P4-3 重试耗尽最终失败（attempt=3, final=true）',
      failures.length === 3 && failures[2].attempt === 3 && failures[2].final === true,
      JSON.stringify(failures[2]),
    )
    const afterFinal = scheduler.list().schedules.find((item) => item.id === retrySchedule.id)
    check(
      'P4-3 最终失败后连续失败计数=1 且重置重试链',
      afterFinal?.consecutiveFailures === 1 && afterFinal?.nextAttempt === 0,
      JSON.stringify({ consecutiveFailures: afterFinal?.consecutiveFailures, nextAttempt: afterFinal?.nextAttempt }),
    )
    scheduler.remove(retrySchedule.id)

    // 连续失败自动停用
    const disableSchedule = scheduler.create({
      name: 'disable',
      workflowId: 'wf-disable',
      intervalMs: 10_000,
      disableAfterFailures: 2,
    })
    const base = Date.now()
    await scheduler.tick(base + 10_000)
    await scheduler.tick(base + 20_000)
    const firedAfterDisable = await scheduler.tick(base + 30_000)
    const disabled = scheduler.list().schedules.find((item) => item.id === disableSchedule.id)
    check(
      'P4-3 连续失败到阈值自动停用',
      firedAfterDisable === 0 && disabled?.enabled === false,
      JSON.stringify({ firedAfterDisable, enabled: disabled?.enabled, consecutiveFailures: disabled?.consecutiveFailures }),
    )
    scheduler.remove(disableSchedule.id)

    // 成功后清零
    let succeed = false
    const recover = new SchedulerService({
      run: async () => {
        if (!succeed) throw new Error('first')
        return { ok: true }
      },
    })
    const recoverSchedule = recover.create({
      name: 'recover',
      workflowId: 'wf-recover',
      intervalMs: 10_000,
      disableAfterFailures: 1,
    })
    const recoverBase = Date.now()
    await recover.tick(recoverBase + 10_000)
    const afterFail = recover.list().schedules.find((item) => item.id === recoverSchedule.id)
    check(
      'P4-3 单次失败即停用（disableAfterFailures=1）',
      afterFail?.enabled === false && afterFail?.consecutiveFailures === 1,
      JSON.stringify({ enabled: afterFail?.enabled, consecutiveFailures: afterFail?.consecutiveFailures }),
    )
    recover.setEnabled(recoverSchedule.id, true)
    succeed = true
    const reenabled = recover.list().schedules.find((item) => item.id === recoverSchedule.id)
    await recover.tick(reenabled.nextRunAt + 1)
    const afterSuccess = recover.list().schedules.find((item) => item.id === recoverSchedule.id)
    check(
      'P4-3 成功后连续失败计数清零',
      afterSuccess?.consecutiveFailures === 0 && afterSuccess?.enabled === true,
      JSON.stringify({ consecutiveFailures: afterSuccess?.consecutiveFailures, enabled: afterSuccess?.enabled }),
    )
    recover.remove(recoverSchedule.id)
  }

  // ------------------------------------------------------------------ P4-5 / P4-11
  const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
  const { SubagentService } = await import(moduleURL('dist/services/subagents.js'))
  {
    let calls = 0
    const sessionService = new SessionService(
      {
        async *chatStream() {
          calls += 1
          const text = `回答 ${calls}`
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      enhancements(),
    )
    const { sessionId: parent } = sessionService.create({ title: 'p4-parent' })
    const subagents = new SubagentService(sessionService)
    const child = await subagents.runAndWait(parent, '子任务', {
      selection: { provider: 'test', model: 'test' },
      timeoutMs: 5_000,
    })
    check('P4-5 子智能体执行成功', child.status === 'done', `status=${child.status}`)

    const descendants = subagents.listDescendants(parent)
    check(
      'P4-5 listDescendants 返回直接子',
      descendants.entries.length === 1 && descendants.entries[0].childSessionId === child.childSessionId,
      JSON.stringify(descendants.entries),
    )

    const sent = subagents.send(parent, child.childSessionId, [{ type: 'text', text: '继续' }])
    check(
      'P4-5 send 返回 messageId',
      typeof sent.messageId === 'string' && sent.messageId.length > 0,
      JSON.stringify(sent),
    )

    const reported = subagents.report(child.childSessionId, '报告内容')
    check(
      'P4-5 report 回到父会话',
      reported.reported === true && reported.parentSessionId === parent,
      JSON.stringify(reported),
    )

    const usage = subagents.usageBySubagent(parent)
    check(
      'P4-11 usageBySubagent 聚合',
      usage.agents.length === 1 && usage.totals.agents === 1 && typeof usage.totals.tokens === 'number',
      JSON.stringify(usage.totals),
    )

    const trace = subagents.trace(child.childSessionId)
    check(
      'P4-11 trace 带成本 / 耗时 / 状态',
      typeof trace.cost === 'number' && typeof trace.durationMs === 'number' && typeof trace.status === 'string',
      JSON.stringify({ cost: trace.cost, durationMs: trace.durationMs, status: trace.status }),
    )

    const { sessionId: otherParent } = sessionService.create({ title: 'other-parent' })
    let crossRejected = false
    try {
      subagents.send(otherParent, child.childSessionId, [{ type: 'text', text: 'x' }])
    } catch {
      crossRejected = true
    }
    check('P4-5 跨父 send 被拒绝', crossRejected)
    subagents.dispose()
  }

  // ------------------------------------------------------------------ P4-7 / P4-14 / P4-16
  const p4mod = await loadTs(
    [
      "export * from './subagentCaps.ts';",
      "export * from './subagentTemplates.ts';",
      "export * from './presetRuntime.ts';",
      "export * from './orchestrator.ts';",
      '',
    ].join('\n'),
    servicesDir,
  )
  {
    const merged = p4mod.intersectCapabilities(
      { tools: ['a', 'b', 'c'], sandbox: 'workspace' },
      { tools: ['b', 'c', 'd'], sandbox: 'full' },
    )
    check(
      'P4-7 能力交集（工具取交 / 沙箱取严）',
      JSON.stringify(merged.tools) === JSON.stringify(['b', 'c']) && merged.sandbox === 'workspace',
      JSON.stringify(merged),
    )

    const created = p4mod.createSubagentTemplate({
      name: 'p4-custom',
      prompt: '你是 P4 测试模板',
      tools: ['read_file'],
    })
    check('P4-7 模板创建', created.id.startsWith('tpl-') && created.builtin === false, JSON.stringify(created))

    const updated = p4mod.updateSubagentTemplate(created.id, {
      description: '更新后的描述',
      tools: ['read_file', 'search_text'],
    })
    check(
      'P4-7 模板更新',
      updated?.description === '更新后的描述' && updated.tools?.length === 2,
      JSON.stringify(updated),
    )
    check('P4-7 get 模板', p4mod.getSubagentTemplate('p4-custom')?.id === created.id)
    check(
      'P4-7 内置模板只读',
      p4mod.updateSubagentTemplate('builtin-researcher', { description: 'x' }) === undefined,
    )
    let dupThrew = false
    try {
      p4mod.createSubagentTemplate({ name: 'researcher', prompt: 'x' })
    } catch {
      dupThrew = true
    }
    check('P4-7 重名拒绝', dupThrew)
    const refs = p4mod.validateTemplateReferences(['researcher', 'nope'])
    check(
      'P4-7 预设引用校验',
      refs.ok === false && JSON.stringify(refs.missing) === JSON.stringify(['nope']),
      JSON.stringify(refs),
    )

    const runtime = p4mod.resolvePresetRuntime(
      {
        schema: 'wexora.agent-preset/v2',
        subagents: { templates: ['researcher', 'missing'], maxConcurrent: 2 },
        workflow: { id: 'wf-1' },
        mcp: { servers: ['github'] },
        skills: { include: ['pdf'] },
      },
      'preset-x',
    )
    check(
      'P4-16 解析模板（缺失跳过）',
      runtime.templates.length === 1 && runtime.templates[0].name === 'researcher',
      JSON.stringify(runtime.templates.map((item) => item.name)),
    )
    check(
      'P4-16 缺失模板',
      JSON.stringify(runtime.missingTemplates) === JSON.stringify(['missing']),
      JSON.stringify(runtime.missingTemplates),
    )
    check(
      'P4-16 工作流 / MCP / 技能 / 并发',
      runtime.workflowId === 'wf-1' &&
        runtime.mcpServers[0] === 'github' &&
        runtime.skillsInclude[0] === 'pdf' &&
        runtime.maxConcurrent === 2,
      JSON.stringify(runtime),
    )
    const issues = p4mod.presetRuntimeIssues({
      schema: 'wexora.agent-preset/v2',
      subagents: { templates: ['missing'] },
    })
    check(
      'P4-16 引用问题',
      issues.length === 1 && issues[0].includes('missing'),
      JSON.stringify(issues),
    )

    const steps = []
    const okResult = await p4mod.runOrchestration({
      task: '测试任务',
      roles: [
        { name: 'a', prompt: 'A' },
        { name: 'b', prompt: 'B' },
      ],
      maxRounds: 2,
      runner: async ({ role }) => (role.name === 'a' ? '第一步' : '[done] 完成'),
      onStep: (step) => steps.push(step),
    })
    check(
      'P4-14 编排完成（[done] 停止 + onStep）',
      okResult.status === 'finished' && okResult.rounds === 1 && steps.length === 2,
      JSON.stringify({ status: okResult.status, rounds: okResult.rounds, steps: steps.length }),
    )

    const failures = []
    const failResult = await p4mod.runOrchestration({
      task: 't',
      roles: [{ name: 'a', prompt: 'A' }],
      maxRounds: 1,
      retryPerRole: 1,
      runner: async () => {
        throw new Error('角色失败')
      },
      onFailure: (failure) => failures.push(failure),
    })
    check(
      'P4-14 单角色重试（onFailure 两次）',
      failResult.status === 'failed' &&
        failures.length === 2 &&
        failures[0].attempt === 1 &&
        failures[1].attempt === 2,
      JSON.stringify(failures),
    )
  }

  // ------------------------------------------------------------------ P4-15
  const { createServer } = await import(moduleURL('dist/server.js'))
  {
    const server = createServer({
      host: '127.0.0.1',
      port: 0,
      health: {
        version: 'p4-test',
        dependencies: () => ({ sessions: 3 }),
      },
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((response) => response.json())
    check(
      'P4-15 健康检查 live / ready',
      health.ok === true && health.live === true && health.ready === true,
      JSON.stringify(health),
    )
    check(
      'P4-15 版本 / 依赖 / uptime',
      health.version === 'p4-test' &&
        health.dependencies?.sessions === 3 &&
        typeof health.uptimeMs === 'number',
      JSON.stringify(health),
    )
    await new Promise((resolve) => server.close(resolve))
  }

  // ------------------------------------------------------------------ P4-1
  const { WorkflowEngine } = await import(moduleURL('dist/workflow/engine.js'))
  const { parseWorkflow } = await import(moduleURL('dist/workflow/artifacts.js'))
  {
    const seen = []
    const engine = new WorkflowEngine({
      tools: { run: async () => ({ content: '' }) },
      llm: { chat: async () => '' },
      runSubagent: async ({ runId, nodeId, prompt, role }) => {
        seen.push({ runId, nodeId, prompt, role })
        return { text: '子代理结果' }
      },
    })
    const spec = parseWorkflow({
      id: 'p4-subagent',
      name: 'subagent',
      nodes: [
        {
          id: 'n1',
          type: 'subagent',
          depends_on: [],
          config: { prompt: '做点事', role: 'researcher' },
          body: [],
        },
      ],
    })
    const run = await engine.run(spec, {}, 'p4-run')
    check(
      'P4-1 subagent 节点执行',
      run.status === 'finished' &&
        seen[0]?.prompt === '做点事' &&
        seen[0]?.role === 'researcher' &&
        seen[0]?.runId === 'p4-run',
      JSON.stringify(seen[0]),
    )
  }

  // ---------------------------------------------------------------- A-5 工作流引擎硬化
  {
    const { WorkflowEngine: WfEngine } = await import(moduleURL('dist/workflow/engine.js'))
    const { parseWorkflow } = await import(moduleURL('dist/workflow/artifacts.js'))
    const http = await import('node:http')
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))
    const makeSpec = (nodes, outputs = []) => parseWorkflow({ id: 'a5-' + Math.random().toString(36).slice(2, 7), name: 'a5', nodes, outputs })

    // ① wait: 60 在 0.3s 后 abort → 2s 内返回 cancelled
    {
      const engine = new WfEngine({ tools: { run: async () => ({}) }, llm: { chat: async () => '' } })
      const spec = makeSpec([{ id: 'w', type: 'wait', config: { seconds: 60 } }])
      const controller = new AbortController()
      const t0 = Date.now()
      const pending = engine.run(spec, {}, 'a5-wait-abort', controller.signal)
      setTimeout(() => controller.abort(), 300)
      const run = await pending
      const elapsed = Date.now() - t0
      check('A-5 ① wait 节点响应 abort 并返回 cancelled', run.status === 'cancelled' && elapsed < 2_000, JSON.stringify({ status: run.status, elapsed }))
    }

    // ② tool 超时后传给 tools.run 的 signal.aborted === true
    {
      let seenToolSignal
      const engine = new WfEngine({
        nodeTimeoutMs: 200,
        tools: {
          run: (_name, _args, opts) => {
            seenToolSignal = opts?.signal
            return new Promise(() => {})
          },
        },
        llm: { chat: async () => '' },
      })
      const spec = makeSpec([{ id: 'slow-tool', type: 'tool', tool: 'run_command' }])
      const t0 = Date.now()
      const run = await engine.run(spec, {}, 'a5-tool-timeout')
      const elapsed = Date.now() - t0
      check('A-5 ② tool 超时中止底层 signal 且快速失败', run.status === 'failed' && seenToolSignal?.aborted === true && elapsed < 1_500, JSON.stringify({ status: run.status, aborted: seenToolSignal?.aborted, elapsed }))
    }

    // ③ foreach parallel:true 耗时 < 串行一半
    {
      const makeRunnerEngine = () => new WfEngine({
        maxParallel: 4,
        tools: { run: async () => { await sleepMs(150); return { output: 'done' } } },
        llm: { chat: async () => '' },
      })
      const serialEngine = makeRunnerEngine()
      const serialSpec = makeSpec([{ id: 'fe', type: 'foreach', config: { items: [1, 2, 3, 4, 5, 6] }, body: [{ id: 'fe-body-s', type: 'tool', tool: 'sleep_tool' }] }])
      let t0 = Date.now()
      const serialRun = await serialEngine.run(serialSpec, {}, 'a5-fe-serial')
      const serialMs = Date.now() - t0

      const parallelSpec = makeSpec([{ id: 'fe', type: 'foreach', config: { items: [1, 2, 3, 4, 5, 6], parallel: true, concurrency: 3 }, body: [{ id: 'fe-body-p', type: 'tool', tool: 'sleep_tool' }] }])
      t0 = Date.now()
      const parallelRun = await makeRunnerEngine().run(parallelSpec, {}, 'a5-fe-parallel')
      const parallelMs = Date.now() - t0
      check('A-5 ③ foreach parallel 耗时 < 串行一半', parallelRun.status === 'finished' && parallelRun.nodes.fe?.output?.length === 6 && parallelMs < serialMs * 0.5, JSON.stringify({ serialMs, parallelMs }))
    }

    // ④ loop + until 满足条件即停（而非跑满 max_iterations）
    {
      let n = 0
      const engine = new WfEngine({
        tools: { run: async () => { n += 1; return { output: { count: n } } } },
        llm: { chat: async () => '' },
      })
      const spec = makeSpec([{ id: 'lp', type: 'loop', config: { max_iterations: 10, until: 'loop.last.count >= 3' }, body: [{ id: 'loop-body-tool', type: 'tool', tool: 'incr' }] }])
      const run = await engine.run(spec, {}, 'a5-loop-until')
      check('A-5 ④ loop + until 在条件满足时停止', run.status === 'finished' && n === 3, JSON.stringify({ n, status: run.status, err: run.error }))
    }

    // ⑤ executeNodeInScope 复用 retry 语义
    {
      let tries = 0
      const engine = new WfEngine({
        tools: { run: async () => { tries += 1; if (tries < 3) throw new Error('transient'); return { output: 'ok-after-retry' } } },
        llm: { chat: async () => '' },
      })
      const spec = makeSpec([{ id: 'fe-retry', type: 'foreach', config: { items: [1] }, body: [{ id: 'retry-body-child', type: 'tool', tool: 'flaky', retry: 2 }] }])
      const run = await engine.run(spec, {}, 'a5-foreach-retry')
      check('A-5 ⑤ foreach 子节点复用 retry', run.status === 'finished' && tries === 3 && run.nodes['fe-retry']?.output?.[0] === 'ok-after-retry', JSON.stringify({ tries, out: run.nodes['fe-retry']?.output }))
    }

    // ⑥ http SSRF：127.0.0.1:1 拒绝且错误含 host not allowed；allowHosts 白名单放行；非白名单带 secrets 拒绝
    {
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, auth: req.headers['x-api-key'] ?? null }))
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const port = server.address().port
      try {
        const engine = new WfEngine({
          tools: { run: async () => ({}) },
          llm: { chat: async () => '' },
          secrets: { TOKEN: 's3cr3t-value' },
        })
        const blocked = await engine.run(makeSpec([{ id: 'http-block', type: 'http', config: { url: 'http://127.0.0.1:1/' } }]), {}, 'a5-http-block')
        check('A-5 ⑥ http 默认拒绝本机回环并含 host not allowed', blocked.status === 'failed' && (blocked.nodes['http-block']?.error ?? '').includes('host not allowed'), JSON.stringify(blocked.nodes['http-block']))

        const allowed = await engine.run(makeSpec([{
          id: 'http-allow', type: 'http',
          config: { url: 'http://127.0.0.1:' + port + '/ok', allowHosts: ['127.0.0.1'], headers: { 'X-Api-Key': '{{secrets.TOKEN}}' } },
        }]), {}, 'a5-http-allow')
        check('A-5 ⑥ http allowHosts 白名单通过且白名单 host 可注入 secret', allowed.status === 'finished' && allowed.nodes['http-allow']?.output?.body?.auth === 's3cr3t-value', JSON.stringify(allowed.nodes['http-allow']))

        const leakBlocked = await engine.run(makeSpec([{
          id: 'http-leak', type: 'http',
          config: { url: 'http://localhost:' + port + '/ok', allowHosts: ['127.0.0.1'], headers: { 'X-Api-Key': '{{secrets.TOKEN}}' } },
        }]), {}, 'a5-http-leak')
        check('A-5 ⑥ 非白名单 host 带 secrets 请求头被拒绝', leakBlocked.status === 'failed' && (leakBlocked.nodes['http-leak']?.error ?? '').includes('secrets'), JSON.stringify(leakBlocked.nodes['http-leak']))
      } finally {
        server.close()
      }
    }
  }


  // ------------------------------------------------------------------ C-11 生命周期事件对与审计 runId
  {
    const { SessionService: SS2 } = await import(moduleURL('dist/services/sessions.js'))
    const { SubagentService: Sub2 } = await import(moduleURL('dist/services/subagents.js'))
    const { auditLog } = await import(moduleURL('dist/services/audit.js'))
    const { runWithToolTrace } = await import(moduleURL('dist/services/toolPermissions.js'))
    let seq2 = 0
    const ss2 = new SS2(
      {
        async *chatStream() {
          seq2 += 1
          const text = 'C11-回复-' + seq2
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      enhancements(),
    )
    const { sessionId: parent2 } = ss2.create({ title: 'c11-parent' })
    const sub2 = new Sub2(ss2)
    const child2 = await sub2.runAndWait(parent2, 'C11 验证子任务', { selection: { provider: 'test', model: 'test' }, timeoutMs: 5_000 })
    const types = ['subagent/start', 'subagent/progress', 'subagent/result', 'subagent/end']
    const allEvents = ss2.history(parent2).events.map((item) => item.event).filter((e) => types.includes(e.type) && e.data?.childSessionId === child2.childSessionId)
    const starts = allEvents.filter((e) => e.type === 'subagent/start')
    const progresses = allEvents.filter((e) => e.type === 'subagent/progress')
    const resultsE = allEvents.filter((e) => e.type === 'subagent/result')
    const ends = allEvents.filter((e) => e.type === 'subagent/end')
    const runIds = new Set(allEvents.map((e) => e.data?.runId).filter(Boolean))
    check(
      'C-11 ① 一次 runAndWait 产出 1 start + ≥1 progress + ≥1 result + 1 end 且 runId 相同',
      child2.status === 'done' && starts.length === 1 && progresses.length >= 1 && resultsE.length >= 1 && ends.length === 1 && runIds.size === 1 && typeof ends[0].data.runId === 'string',
      JSON.stringify({ counts: [starts.length, progresses.length, resultsE.length, ends.length], runIds: [...runIds] }),
    )
    const endUsage = ends[0]?.data?.usage
    const usageRow = sub2.usageBySubagent(parent2).agents.find((a) => a.childSessionId === child2.childSessionId)
    check(
      'C-11 ② subagent/end usage.tokens 与 usageBySubagent 一致',
      endUsage !== undefined && endUsage.tokens === usageRow?.tokens,
      JSON.stringify({ endUsage, usageRow: usageRow?.tokens }),
    )

    const runId = ends[0]?.data?.runId
    runWithToolTrace({ runId, rpcId: 'rpc-c11-99', turn: 3 }, () => {
      auditLog.record({ type: 'permission.granted', sessionId: child2.childSessionId, actor: 'user', target: 'run_command', outcome: 'allowed-once' })
    })
    const found = auditLog.list(2000, 'permission.granted', runId)
    check(
      'C-11 ③ 审计条目带 runId 且可按 runId 检索 permission.granted',
      found.length === 1 && found[0].runId === runId && found[0].rpcId === 'rpc-c11-99' && found[0].turn === 3 && auditLog.verify().ok === true,
      JSON.stringify(found),
    )
    sub2.dispose()
  }

  // ------------------------------------------------------------------ A-6 值边界 / A-9 任务中心
  {
    const { WorkflowEngine, materializeNodeOutput } = await import(moduleURL('dist/workflow/engine.js'))
    // 1) 纯函数校验：循环引用 / 函数 / NaN 抛可读 WorkflowError，不触发裸 JSON.stringify 异常
    let cycleMsg = ''
    try {
      const cyc = { a: 1 }
      cyc.self = cyc
      materializeNodeOutput(cyc, 'bad-cycle')
    } catch (err) {
      cycleMsg = err instanceof Error ? err.message : String(err)
    }
    check('A-6 循环引用输出报可读边界错误而非 JSON.stringify 抛错', cycleMsg.includes('循环引用') && cycleMsg.includes('bad-cycle'), cycleMsg)

    // 2) 端到端：tool runner 返回循环引用对象 → run() 将该节点判 failed 且错误可读
    const engine = new WorkflowEngine({
      tools: {
        run: async () => {
          const out = { ok: true }
          out.self = out
          return { output: out }
        },
      },
      llm: { chat: async () => 'ok' },
    })
    const spec = {
      version: 1,
      id: 'wf-a6-cycle',
      name: 'wf-a6-cycle',
      description: '',
      inputs: {},
      outputs: ['bad'],
      nodes: [{ id: 'bad', type: 'tool', tool: 'x_cycle', depends_on: [], retry: 0, retry_delay_ms: 0, timeout_secs: 0, optional: false, config: {}, args: {} }],
    }
    // spec 若字段不全则用 as any 容错（engine 只读 nodes / outputs / edges）
    spec.edges = []
    const runRes = await engine.run(spec, {}, 'run-a6-cycle')
    check('A-6 引擎端到端拦截循环引用节点输出', runRes.status === 'failed' && String(runRes.error ?? '').includes('循环引用'), JSON.stringify({ status: runRes.status, error: runRes.error }))
    const okClone = materializeNodeOutput({ list: [1, 2, 3] }, 'ok-node')
    check('A-6 合法输出 structuredClone 隔离', JSON.stringify(okClone) === '{"list":[1,2,3]}' && okClone !== undefined, JSON.stringify(okClone))

    // A-9：taskCenter.list() 能返回 kind='botItem' 条目；scope 迁移表在 schema.ts
    const { TaskCenter } = await import(moduleURL('dist/services/taskCenter.js'))
    const { migrateFile, TASK_SCOPE_MIGRATIONS } = await import(moduleURL('dist/store/schema.js'))
    const tc = new TaskCenter()
    tc.registerSource('botItem', () => [{
      id: 'botItem:test-uid-1',
      kind: 'botItem',
      refId: 'test-uid-1',
      title: '来自 bot 的待办',
      status: 'pending',
      revision: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }])
    const listView = tc.list({ kind: ['botItem'] })
    check('A-9 taskCenter.list() 返回 kind=botItem 条目', listView.items.some((it) => it.kind === 'botItem' && it.refId === 'test-uid-1'), JSON.stringify(listView.items.slice(0, 2)))

    const legacyFile = path.join(tmp, 'legacy-tasks-scope.json')
    fs.writeFileSync(legacyFile, JSON.stringify({ tasks: [{ id: 't1', title: 'old' }], crossSession: [{ id: 't2' }] }), 'utf8')
    const mig = migrateFile(legacyFile, TASK_SCOPE_MIGRATIONS, () => ({}))
    check('A-9 store/schema.ts 迁移表为旧 tasks 补 scope 且幂等持久化',
      mig.migrated === true && mig.data.tasks?.[0]?.scope === 'session' && mig.data.crossSession?.[0]?.scope === 'global' && mig.data._schemaVersion === 1,
      JSON.stringify({ migrated: mig.migrated, data: mig.data }))
  }

} catch (error) {
  check('执行未预期异常', false, String(error))
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败可忽略 */
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)