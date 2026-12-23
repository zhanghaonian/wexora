/**
 * RPC 冒烟测试：逐个调用已注册方法，检查是否返回 ok。
 *
 * 用法：node server/scripts/verify.mjs [baseUrl]
 */
const base = process.argv[2] ?? 'http://127.0.0.1:8000'
let seq = 0

async function call(method, payload) {
  seq += 1
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: String(seq), method, payload }),
  })
  const body = await response.json()
  return body.result
}

const cases = [
  ['host.describe', {}],
  ['host.pickDirectory', {}],
  ['host.listDirectory', {}],
  ['host.openPath', {}],
  ['settings.describe', {}],
  ['settings.openDocument', {}],
  ['credentials.describe', { refs: ['LONGCAT_API_KEY'] }],
  ['audit.list', { limit: 10 }],
  ['audit.export', {}],
  ['toolPermission.listRules', {}],
  ['llm.providers', {}],
  ['llm.models', {}],
  ['workspace.list', {}],
  ['session.list', {}],
  ['session.search', { query: 'x' }],
  ['skill.list', {}],
  ['agentPreset.list', {}],
  ['agentPreset.read', { agentPreset: 'default' }],
  ['agentPreset.openDocument', { agentPreset: 'default' }],
  ['bot.list', {}],
  ['bot.item.counts', { botId: 'bot-smoke' }],
  ['bot.automation.list', {}],
  ['bot.connector.list', {}],
  ['bot.worker.list', {}],
  ['bot.room.list', {}],
  ['bot.folder.list', {}],
  ['bot.template.list', {}],
  ['bot.search', { query: 'x' }],
  ['bot.usage', { botId: 'bot-smoke' }],
  ['bot.audit', {}],
  ['bot.reload', {}],
]

const results = []
for (const [method, payload] of cases) {
  try {
    const result = await call(method, payload)
    const ok = result?.ok === true
    results.push({ method, ok, detail: ok ? '' : JSON.stringify(result?.error ?? result).slice(0, 120) })
  } catch (error) {
    results.push({ method, ok: false, detail: String(error).slice(0, 120) })
  }
}

// 会话生命周期。
try {
  const created = await call('session.create', {})
  const sessionId = created.value.sessionId
  results.push({ method: 'session.create', ok: created.ok === true, detail: sessionId })
  // 子智能体：形状与链路一起验（parentSessionId 必需，空 payload 会被拒）。
  const subList = await call('subagent.list', { parentSessionId: sessionId })
  results.push({
    method: 'subagent.list',
    ok: subList.ok === true && Array.isArray(subList.value.entries) && typeof subList.value.parentAvailable === 'boolean',
    detail: subList.ok ? '' : JSON.stringify(subList).slice(0, 160),
  })
  const subPrompt = await call('subagent.prompt', {
    parentSessionId: sessionId,
    childSessionId: `child-verify-${Date.now().toString(36)}`,
    mode: 'continuable',
    content: [{ type: 'text', text: '你好' }],
  })
  results.push({
    method: 'subagent.prompt',
    ok: subPrompt.ok === true && typeof subPrompt.value.messageId === 'string',
    detail: subPrompt.ok ? '' : JSON.stringify(subPrompt).slice(0, 160),
  })
  const subAfter = await call('subagent.list', { parentSessionId: sessionId })
  const child = subAfter.ok
    ? subAfter.value.entries.find((entry) => entry.kind === 'child' && entry.mode === 'continuable')
    : undefined
  if (child !== undefined) {
    const subHistory = await call('subagent.history', {
      parentSessionId: sessionId,
      childSessionId: child.id,
      mode: 'continuable',
    })
    results.push({
      method: 'subagent.history',
      ok: subHistory.ok === true && Array.isArray(subHistory.value.events),
      detail: subHistory.ok ? '' : JSON.stringify(subHistory).slice(0, 160),
    })
    const subInterrupt = await call('subagent.interrupt', {
      parentSessionId: sessionId,
      childSessionId: child.id,
      mode: 'continuable',
    })
    results.push({
      method: 'subagent.interrupt',
      ok: subInterrupt.ok === true && subInterrupt.value.accepted === true,
      detail: '',
    })
  }
  const hist = await call('session.history', { sessionId })
  results.push({ method: 'session.history', ok: hist.ok === true, detail: '' })
  const models = await call('session.models', { sessionId })
  results.push({
    method: 'session.models',
    ok: models.ok === true && models.value.current !== undefined && models.value.routable !== undefined,
    detail: models.ok ? '' : JSON.stringify(models).slice(0, 160),
  })
  const sel = await call('session.selectModel', { sessionId, provider: 'deepseek', model: 'deepseek-chat' })
  results.push({ method: 'session.selectModel', ok: sel.ok === true, detail: '' })
  const ren = await call('session.rename', { sessionId, title: '验证会话' })
  results.push({ method: 'session.rename', ok: ren.ok === true, detail: '' })
  const fork = await call('session.fork', { sessionId })
  results.push({ method: 'session.fork', ok: fork.ok === true, detail: '' })
  const cancel = await call('session.cancel', { sessionId })
  results.push({ method: 'session.cancel', ok: cancel.ok === true && cancel.value.accepted === true, detail: '' })
  const queue = await call('session.updateQueue', { sessionId, itemId: 'm1', action: { kind: 'remove' } })
  results.push({ method: 'session.updateQueue', ok: queue.ok === true && queue.value.accepted === true, detail: '' })
  const archived = await call('workspace.archiveSession', { sessionId })
  results.push({ method: 'workspace.archiveSession', ok: archived.ok === true, detail: '' })
  const goal = await call('goal.create', { sessionId, objective: '测试目标' })
  results.push({ method: 'goal.create', ok: goal.ok === true && goal.value.ref !== undefined, detail: '' })
  if (goal.ok) {
    let ref = goal.value.ref
    for (const action of ['pause', 'resume', 'complete']) {
      const outcome = await call(`goal.${action}`, { sessionId, ref })
      results.push({ method: `goal.${action}`, ok: outcome.ok === true, detail: outcome.ok ? '' : JSON.stringify(outcome).slice(0, 120) })
      if (outcome.ok) ref = outcome.value.ref
    }
    const cleared = await call('goal.clear', { sessionId, ref })
    results.push({ method: 'goal.clear', ok: cleared.value?.cleared === true, detail: '' })
  }
} catch (error) {
  results.push({ method: 'session-life', ok: false, detail: String(error).slice(0, 160) })
}

// ---- 迁移域：skill / mcp / job / workflow ----
try {
  // Skill
  const skillName = `周报生成-${Date.now().toString(36)}`
  const skill = await call('skill.create', { name: skillName, description: '汇总周报', triggers: ['周报'], instruction: '步骤：1. 收集 2. 汇总' })
  results.push({ method: 'skill.create', ok: skill.ok === true, detail: skill.ok ? '' : JSON.stringify(skill).slice(0, 120) })
  const skillList = await call('skill.list', {})
  results.push({ method: 'skill.list(含新建)', ok: skillList.ok === true && skillList.value.skills.some((item) => item.name === skillName), detail: '' })
  const skillRescan = await call('skill.rescan', {})
  results.push({ method: 'skill.rescan', ok: skillRescan.ok === true, detail: '' })

  // MCP（只测管理面，不连真实服务器）
  const mcpList = await call('mcp.list', {})
  results.push({ method: 'mcp.list', ok: mcpList.ok === true, detail: '' })
  const mcpBad = await call('mcp.create', { name: 'x', transport: 'stdio', command: '' })
  results.push({ method: 'mcp.create(校验拒绝)', ok: mcpBad.ok === false, detail: '' })

  // 本地技能目录（「MCP 与技能」页的读面；不写盘，只验证目录清单与读取）
  const skillDirList = await call('skillDir.list', {})
  results.push({ method: 'skillDir.list', ok: skillDirList.ok === true && Array.isArray(skillDirList.value.skills), detail: '' })
  const skillDirPath = await call('skillDir.path', {})
  results.push({ method: 'skillDir.path', ok: skillDirPath.ok === true && typeof skillDirPath.value.path === 'string', detail: '' })
  const skillDirMissing = await call('skillDir.read', { path: '' })
  results.push({ method: 'skillDir.read(缺路径报错)', ok: skillDirMissing.ok === false, detail: '' })
  const skillDirOutside = await call('skillDir.read', { path: 'C:\\Windows\\win.ini' })
  results.push({ method: 'skillDir.read(越界拒绝)', ok: skillDirOutside.ok === false, detail: '' })

  // Jobs
  const jobList = await call('job.list', {})
  results.push({ method: 'job.list', ok: jobList.ok === true, detail: '' })
  const jobMissing = await call('job.output', { id: 'job-missing', tailBytes: 100 })
  results.push({ method: 'job.output(不存在报错)', ok: jobMissing.ok === false, detail: '' })

  // Workflow
  const wf = {
    id: 'wf-verify',
    name: '验证工作流',
    inputs: [{ name: 'topic', required: true }],
    nodes: [
      { id: 'ask', type: 'llm', title: '生成', prompt: '说说 {{inputs.topic}}', depends_on: [] },
      { id: 'show', type: 'present', title: '汇总', sources: ['ask'], depends_on: ['ask'] },
    ],
  }
  const wfValidate = await call('workflow.validate', { workflow: wf })
  results.push({ method: 'workflow.validate', ok: wfValidate.ok === true && wfValidate.value.ok === true, detail: JSON.stringify(wfValidate.value).slice(0, 120) })
  const wfSave = await call('workflow.save', { workflow: wf, overwrite: true })
  results.push({ method: 'workflow.save', ok: wfSave.ok === true, detail: '' })
  const wfList = await call('workflow.list', {})
  results.push({ method: 'workflow.list', ok: wfList.ok === true && wfList.value.workflows.some((item) => item.id === 'wf-verify'), detail: '' })
  const wfGet = await call('workflow.get', { id: 'wf-verify' })
  results.push({ method: 'workflow.get', ok: wfGet.ok === true && Array.isArray(wfGet.value.layers), detail: '' })
  const wfBad = await call('workflow.validate', { workflow: { id: 'bad', nodes: [{ id: 'a', type: 'tool', tool: '' }] } })
  results.push({ method: 'workflow.validate(坏工件报错)', ok: wfBad.ok === true && wfBad.value.ok === false, detail: '' })
} catch (error) {
  results.push({ method: 'migrated-domains', ok: false, detail: String(error).slice(0, 160) })
}

let failed = 0
for (const row of results) {
  const mark = row.ok ? 'PASS' : 'FAIL'
  if (!row.ok) failed += 1
  console.log(`${mark}  ${row.method}${row.detail ? `  — ${row.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
