/**
 * P0 修复回归：Agent 预设文档 / 编辑 / 会话锁定 / 默认解析器。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p0.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p0-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { AgentPresetService, resolveDefaultAgentPreset } = await import(moduleURL('dist/services/agent-presets.js'))
const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { registerAllMethods } = await import(moduleURL('dist/methods.js'))
const { dispatch } = await import(moduleURL('dist/rpc/router.js'))

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

function textChunk(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
  ]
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

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

// ------------------------------------------------------- P0-2 文档落地 / 打开
{
  const presets = new AgentPresetService()
  const roster = presets.list()
  check('list().hasDocument 为 true', roster.hasDocument === true)
  check('内置预设写入 _system/default.md', fs.existsSync(path.join(dataDir, 'agent-presets', '_system', 'default.md')))
  check('内置预设正文非空', fs.readFileSync(path.join(dataDir, 'agent-presets', '_system', 'default.md'), 'utf8').length > 0)
  const missing = await presets.openDocument('default')
  // P1-3：openDocument 打开的是预设目录（agent.cordis.yml + preset.yml + 层文件）。
  check('openDocument 返回预设目录', typeof missing.path === 'string' && missing.path.endsWith(path.join('_system', 'default')))
  check('预设目录含 agent.cordis.yml', fs.existsSync(path.join(missing.path, 'agent.cordis.yml')))
  // 删掉目录后应降级为「显示路径」而不是假装打开。
  fs.rmSync(missing.path, { recursive: true, force: true })
  const degraded = await presets.openDocument('default')
  check('文档缺失时 opened=false', degraded.opened === false && degraded.hasDocument === false)
}

// ------------------------------------------------------- P0-3 编辑 / 版本历史
{
  const presets = new AgentPresetService()
  presets.copy('default', 'custom', '自定义')
  const updated = presets.update('custom', { content: '# 新正文\n\n只回答一句话。' }, 'tester')
  check('update 返回 draft 状态', updated.status === 'draft' && updated.version === 1, JSON.stringify(updated))
  const read = presets.read('custom')
  check('update 写回正文', read.content.includes('只回答一句话'))
  const entry = presets.list().presets.find((row) => row.id === 'custom')
  check('list 暴露 status/version', entry?.status === 'draft' && entry?.version === 1, JSON.stringify(entry))
  let readOnly = false
  try {
    presets.update('default', { content: 'x' })
  } catch (error) {
    readOnly = error?.code === 'agent-preset-read-only'
  }
  check('系统预设拒绝编辑', readOnly)
}

// ------------------------------------------------------- P0-4 会话预设锁定
{
  const presets = new AgentPresetService()
  const sessions = new SessionService(
    {
      async *chatStream() {
        for (const chunk of textChunk('回复')) yield chunk
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  // 可变 settings：新键 agent-presets.default 优先于旧键
  // wexora-onboarding.defaultAgentPreset，两者都不能再覆盖对方。
  const settingsValues = new Map([
    ['agent-presets', { default: 'researcher' }],
    ['wexora-onboarding', { defaultAgentPreset: 'planner' }],
  ])
  const settingsStub = {
    value: (ns) => settingsValues.get(ns) ?? {},
    update: (ns, patch) => {
      settingsValues.set(ns, { ...(settingsValues.get(ns) ?? {}), ...patch })
      return {}
    },
    list: () => ({ items: [] }),
    record: () => undefined,
  }
  const stub = new Proxy(
    {},
    {
      get: (_target, key) => (key === 'settings' ? settingsStub : settingsStub),
    },
  )
  await registerAllMethods({
    settings: settingsStub,
    credentials: stub,
    llm: stub,
    sessions,
    workspace: stub,
    agentPresets: presets,
    goals: stub,
    skills: stub,
    mcp: stub,
    jobs: stub,
    workflows: stub,
    taskCenter: stub,
    promptLibrary: stub,
    updater: stub,
    resources: stub,
  })

  const { sessionId } = sessions.create({ title: 'blank' })
  const first = await dispatch('agentPreset.select', { sessionId, agentPreset: 'planner' })
  check('空白会话可切换预设', first.ok === true && sessions.agentPresetOf(sessionId) === 'planner', JSON.stringify(first))

  const turn = sessions.prompt(sessionId, {
    content: [{ type: 'text', text: '你好' }],
    provider: 'test',
    model: 'test',
  })
  await turn
  await waitFor(() => sessions.history(sessionId, { limit: 1 }).events.length > 0)
  const locked = await dispatch('agentPreset.select', { sessionId, agentPreset: 'researcher' })
  check('有消息的会话拒绝切换预设', locked.ok === false && locked.error?.code === 'agent-preset-locked', JSON.stringify(locked))
  const same = await dispatch('agentPreset.select', { sessionId, agentPreset: 'planner' })
  check('重复选择同一预设幂等', same.ok === true)

  // --------------------------------------------------- P0-1 默认预设唯一事实
  const listed = await dispatch('agentPreset.list', {})
  const byId = Object.fromEntries((listed.value?.presets ?? []).map((row) => [row.id, row]))
  check(
    'list 的新键 isDefault 覆盖静态默认',
    byId.researcher?.isDefault === true && byId.default?.isDefault === false,
    JSON.stringify({ researcher: byId.researcher?.isDefault, default: byId.default?.isDefault }),
  )
  const created = await dispatch('session.create', { title: 'default-preset' })
  check(
    'session.create 使用新键默认预设',
    created.value?.agentPreset === 'researcher',
    JSON.stringify(created.value),
  )
  // 官方 UI 在 General 里切换默认值后，list / create 必须立刻跟随。
  await dispatch('settings.update', { ns: 'agent-presets', patch: { default: 'planner' } })
  const listedAfter = await dispatch('agentPreset.list', {})
  const plannerAfter = (listedAfter.value?.presets ?? []).find((row) => row.id === 'planner')
  check('设置变更后 list 立即反映新默认', plannerAfter?.isDefault === true, JSON.stringify(plannerAfter))
  const createdAfter = await dispatch('session.create', { title: 'default-preset-2' })
  check('设置变更后 session.create 跟随', createdAfter.value?.agentPreset === 'planner', JSON.stringify(createdAfter.value))
  // 新键清空时回退旧键；旧键也清空时回退静态 isDefault。
  await dispatch('settings.update', { ns: 'agent-presets', patch: { default: '' } })
  const legacyListed = await dispatch('agentPreset.list', {})
  const legacyPlanner = (legacyListed.value?.presets ?? []).find((row) => row.id === 'planner')
  check('新键为空时回退旧键', legacyPlanner?.isDefault === true, JSON.stringify(legacyPlanner))
  await dispatch('settings.update', { ns: 'wexora-onboarding', patch: { defaultAgentPreset: '' } })
  const staticListed = await dispatch('agentPreset.list', {})
  const staticDefault = (staticListed.value?.presets ?? []).find((row) => row.id === 'default')
  check('旧键为空时回退静态 isDefault', staticDefault?.isDefault === true, JSON.stringify(staticDefault))

  // 提示词层（index.ts enhancements.agentPreset）与 list / create 共用同一解析器。
  const direct = resolveDefaultAgentPreset(
    { value: (ns) => (ns === 'agent-presets' ? { default: 'researcher' } : {}) },
    [
      { id: 'default', isDefault: true },
      { id: 'researcher', isDefault: false },
    ],
  )
  check('提示词层共用同一默认解析器', direct === 'researcher', String(direct))
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)