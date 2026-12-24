/**
 * P1 回归：Agent 预设 schema v2 / 官方 Cordis 目录兼容 / 运行时配置执行。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-p1.mjs
 *
 * 覆盖：
 *   P1-1 预设 schema v2（解析 / 校验 / 渲染 / 合并 / 版本兼容）
 *   P1-3 官方 `agent.cordis.yml` 目录（读取 / broken / roots / mount / 锁定）
 *   P1-1 运行时硬边界（tools.allow/deny、limits.maxTurns/maxCostUsd）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-p1-'))
process.env.WEXORA_SERVER_DATA = dataDir
const presetRoot = path.join(dataDir, 'agent-presets')
const workspaceRoot = path.join(dataDir, 'workspace')
fs.mkdirSync(workspaceRoot, { recursive: true })

const schema = await import(moduleURL('dist/services/agentPresetSchema.js'))
const { AgentPresetService } = await import(moduleURL('dist/services/agent-presets.js'))
const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { registerAllMethods } = await import(moduleURL('dist/methods.js'))
const { dispatch } = await import(moduleURL('dist/rpc/router.js'))

const WEXORA_VERSION = JSON.parse(fs.readFileSync(path.join(SERVER, 'package.json'), 'utf8')).version

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]))
  }
  return value
}
function same(name, actual, expected) {
  const a = JSON.stringify(stable(actual))
  const b = JSON.stringify(stable(expected))
  check(name, a === b, `期望 ${b}，实际 ${a}`)
}
function writePreset(id, { composition, metadata, layers = {}, root = presetRoot }) {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  if (composition !== undefined) fs.writeFileSync(path.join(dir, 'agent.cordis.yml'), composition, 'utf8')
  if (metadata !== undefined) fs.writeFileSync(path.join(dir, 'preset.yml'), metadata, 'utf8')
  for (const [name, text] of Object.entries(layers)) fs.writeFileSync(path.join(dir, name), text, 'utf8')
  return dir
}

// ---------------------------------------------------------------- A. v2 schema
{
  const base = schema.defaultPresetConfig('demo', '演示', '示例预设')
  check('defaultPresetConfig 声明 v2 schema', base.schema === schema.PRESET_SCHEMA && base.promptLayers?.[0] === 'prompt.md')

  const normalized = schema.normalizePresetConfig({
    model: { temperature: 3 },
    tools: { deny: ['exec'] },
    limits: { maxTurns: 3 },
    customKey: { a: 1 },
  })
  check('normalize 保留未知字段', JSON.stringify(normalized.config.customKey) === '{"a":1}')
  check('normalize 类型错误只记 issue 不判死', normalized.issues.some((issue) => issue.includes('temperature')))
  same('normalize 收敛合法工具面', normalized.config.tools, { deny: ['exec'] })
  same('normalize 收敛 limits', normalized.config.limits, { maxTurns: 3 })

  const badId = schema.normalizePresetConfig({ id: 'Bad Id' })
  check('normalize 拒绝非法 id', badId.issues.some((issue) => issue.includes('id 不符合')))

  const doc = schema.renderPresetDocument({
    ...schema.defaultPresetConfig('x', 'X'),
    promptLayers: ['prompt.md', 'role.md'],
    tools: { deny: ['exec'] },
    limits: { maxTurns: 2 },
  })
  const parsed = schema.parsePresetDocument(doc, {
    id: 'x',
    trust: 'user',
    layers: { 'prompt.md': '你是 X。', 'role.md': '只说中文。' },
  })
  check('v2 文档解析为 wexora-v2', parsed.format === 'wexora-v2', String(parsed.format))
  check('v2 文档无 issue', parsed.issues.length === 0, JSON.stringify(parsed.issues))
  check('promptLayers 按序拼接', parsed.prompt === '你是 X。\n\n只说中文。', JSON.stringify(parsed.prompt))
  check('v2 文档默认可兼容', parsed.compatible === true && parsed.broken === undefined)

  const roundTrip = schema.parsePresetDocument(schema.renderPresetDocument(parsed.config), {
    id: 'x',
    trust: 'user',
    layers: parsed.layers,
  })
  same('render → parse 配置往返一致', roundTrip.config, parsed.config)

  const cordis = schema.parsePresetDocument(
    '- plugin: "@scope/alpha"\n  options:\n    level: 1\n- name: beta\n',
    { id: 'official', trust: 'user', layers: { 'role.md': '官方提示词' } },
  )
  check('Cordis 列表解析为 cordis', cordis.format === 'cordis', String(cordis.format))
  check('Cordis 原文逐字保留', cordis.composition.includes('@scope/alpha') && cordis.composition.includes('name: beta'))
  check('Cordis 预设可用层文件当提示词', cordis.prompt === '官方提示词', JSON.stringify(cordis.prompt))

  const badRow = schema.parsePresetDocument('- plugin: ""\n- 42\n', { id: 'bad', trust: 'user' })
  check('Cordis 非法插件行判 broken', typeof badRow.broken === 'string' && badRow.broken.includes('具名插件行'), String(badRow.broken))

  const badYaml = schema.parsePresetDocument('a: [1, 2\n', { id: 'bad', trust: 'user' })
  check('坏 YAML 判 broken', typeof badYaml.broken === 'string' && badYaml.broken.includes('YAML'), String(badYaml.broken))

  const empty = schema.parsePresetDocument('   \n', { id: 'bad', trust: 'user' })
  check('空文档判 broken', empty.broken === 'agent.cordis.yml 为空', String(empty.broken))

  const legacy = schema.parsePresetDocument('# 角色\n\n你是旧预设。', { id: 'old', trust: 'user' })
  check('旧 markdown 文档不判死', legacy.format === 'legacy' && legacy.broken === undefined, JSON.stringify({ format: legacy.format, broken: legacy.broken }))
  check('旧 markdown 正文完整保留', legacy.prompt.includes('你是旧预设。'), JSON.stringify(legacy.prompt))

  const compatible = schema.validatePresetConfig(
    { schema: schema.PRESET_SCHEMA, compatibility: { minWexoraVersion: WEXORA_VERSION } },
    { id: 'x', currentVersion: WEXORA_VERSION },
  )
  check('minWexoraVersion 等于当前版本可通过', compatible.ok === true, JSON.stringify(compatible.issues))

  const incompatible = schema.validatePresetConfig(
    { schema: schema.PRESET_SCHEMA, compatibility: { minWexoraVersion: '9.9.9' } },
    { id: 'x', currentVersion: WEXORA_VERSION },
  )
  check('minWexoraVersion 高于当前版本被拒绝', incompatible.ok === false && incompatible.issues.some((issue) => issue.includes('需要 Wexora')), JSON.stringify(incompatible.issues))

  const merged = schema.mergePresetConfig(
    schema.defaultPresetConfig('m', 'M'),
    { tools: { deny: ['exec'] }, limits: { maxTurns: 2 } },
  )
  check('mergePresetConfig 保留未覆盖字段', merged.name === 'M' && merged.promptLayers?.[0] === 'prompt.md')
  same('mergePresetConfig 合并嵌套配置', { tools: merged.tools, limits: merged.limits }, { tools: { deny: ['exec'] }, limits: { maxTurns: 2 } })

  const effective = schema.effectivePresetConfig({ schema: schema.PRESET_SCHEMA })
  check('effective 给安全默认权限', effective.permissions?.sandbox === 'workspace' && effective.permissions?.network === 'loopback')
  same('effective 空数组表示不限制', effective.tools, { allow: [], deny: [], requireApproval: [] })

  check('preset.yml 元数据解析', JSON.stringify(schema.parsePresetMetadata('name: 官方\ndescription: 兼容 dsh\norder: 3\n')) === JSON.stringify({ name: '官方', description: '兼容 dsh', order: 3 }))
  check('preset.yml 渲染可回读', schema.parsePresetMetadata(schema.renderPresetMetadata({ ...schema.defaultPresetConfig('m'), name: '名', description: '述' }) ?? '').name === '名')
}

// ------------------------------------------------------- B. 目录存储 / 版本
{
  const presets = new AgentPresetService()
  const entry = (id) => presets.list().presets.find((row) => row.id === id)

  check('内置预设写入 agent.cordis.yml', fs.existsSync(path.join(presetRoot, '_system', 'default', 'agent.cordis.yml')))
  check('内置预设写入 preset.yml', fs.existsSync(path.join(presetRoot, '_system', 'default', 'preset.yml')))
  check('内置 preset.yml 含展示名', fs.readFileSync(path.join(presetRoot, '_system', 'default', 'preset.yml'), 'utf8').includes('name:'))
  check('内置条目为 v2 + schema', entry('default')?.format === 'wexora-v2' && entry('default')?.schema === 'wexora.agent-preset/v2')
  check('内置条目 root=builtin', entry('default')?.root === 'builtin')
  check('内置条目 hasDocument', entry('default')?.hasDocument === true)
  check('内置条目可兼容', entry('default')?.compatible === true)

  presets.copy('default', 'copy-a', '副本A')
  check('copy 生成预设目录', fs.existsSync(path.join(presetRoot, 'copy-a', 'agent.cordis.yml')))
  check('copy 生成提示词层', fs.existsSync(path.join(presetRoot, 'copy-a', 'prompt.md')))
  check('copy 写入展示名', entry('copy-a')?.name === '副本A', JSON.stringify(entry('copy-a')))

  presets.update('copy-a', {
    config: { tools: { deny: ['exec'] }, limits: { maxTurns: 2 }, permissions: { network: 'none' } },
    content: '你是副本A。',
  })
  const read = presets.read('copy-a')
  same('update(config) 落盘工具面', read.config.tools, { deny: ['exec'] })
  same('update(config) 落盘 limits', read.config.limits, { maxTurns: 2 })
  same('update(config) 落盘权限', read.config.permissions, { network: 'none' })
  check('update(config) 切到 v2 文档', read.format === 'wexora-v2')
  const compositionFile = fs.readFileSync(path.join(presetRoot, 'copy-a', 'agent.cordis.yml'), 'utf8')
  check('agent.cordis.yml 写入 limits', compositionFile.includes('maxTurns: 2'))
  check('agent.cordis.yml 写入 schema', compositionFile.includes('wexora.agent-preset/v2'))
  check('层文件写入正文', fs.readFileSync(path.join(presetRoot, 'copy-a', 'prompt.md'), 'utf8') === '你是副本A。')
  check('read.content 来自层文件', read.content === '你是副本A。', JSON.stringify(read.content))

  const reloaded = new AgentPresetService()
  const reloadedRead = reloaded.read('copy-a')
  check('重启后配置从磁盘恢复', reloadedRead.config.limits?.maxTurns === 2 && reloadedRead.config.tools?.deny?.[0] === 'exec')

  const exported = presets.exportPreset('copy-a')
  const imported = presets.importPreset(exported.dsl)
  check('import 生成新 id', imported.agentPreset !== 'copy-a' && imported.agentPreset.startsWith('copy-a'), imported.agentPreset)
  const importedRead = presets.read(imported.agentPreset)
  same('import 往返工具面', importedRead.config.tools, { deny: ['exec'] })
  same('import 往返 limits', importedRead.config.limits, { maxTurns: 2 })
  check('import 往返正文', importedRead.content === '你是副本A。')
  check('import 写入目录', fs.existsSync(path.join(presetRoot, imported.agentPreset, 'agent.cordis.yml')))

  presets.remove(imported.agentPreset)
  check('remove 删除预设目录', !fs.existsSync(path.join(presetRoot, imported.agentPreset)))
  let removed = false
  try {
    presets.read(imported.agentPreset)
  } catch (error) {
    removed = error?.code === 'agent-preset-not-found'
  }
  check('remove 后记录不可读', removed)
}

// --------------------------------------------------- C. 官方 Cordis 目录兼容
{
  writePreset('official', {
    composition: '- plugin: "@scope/alpha"\n  options:\n    level: 2\n- name: beta\n',
    metadata: 'name: 官方预设\ndescription: 兼容 dsh\norder: 3\n',
    layers: { 'role.md': '官方提示词。' },
  })
  const presets = new AgentPresetService()
  const entry = presets.list().presets.find((row) => row.id === 'official')
  check('官方目录被扫描', entry !== undefined, JSON.stringify(entry))
  check('官方目录格式为 cordis', entry?.format === 'cordis', String(entry?.format))
  check('官方 preset.yml 提供展示名', entry?.name === '官方预设', JSON.stringify(entry?.name))
  check('官方目录默认可兼容', entry?.compatible === true && entry?.broken === undefined)

  const resolved = presets.resolve('official')
  check('resolve 返回 cordis 格式', resolved.format === 'cordis')
  check('resolve 保留组装原文', resolved.composition.includes('@scope/alpha'))
  check('resolve 返回层文件', resolved.layers['role.md'] === '官方提示词。')
  check('resolve 无 broken', resolved.broken === undefined && resolved.issues.length === 0)

  writePreset('broken-missing', { layers: { 'prompt.md': '没有组装文件' } })
  writePreset('broken-yaml', { composition: 'a: [1, 2\n' })
  writePreset('broken-row', { composition: '- 42\n' })
  const afterBroken = new AgentPresetService()
  const brokenMissing = afterBroken.list().presets.find((row) => row.id === 'broken-missing')
  check('缺 agent.cordis.yml 判 broken', brokenMissing?.broken === '缺少 agent.cordis.yml', String(brokenMissing?.broken))
  check('broken 预设 compatible=false', brokenMissing?.compatible === false)
  check('broken 预设仍可 resolve', afterBroken.resolve('broken-missing').broken === '缺少 agent.cordis.yml')
  check('坏 YAML 预设判 broken', afterBroken.list().presets.find((row) => row.id === 'broken-yaml')?.broken?.includes('YAML') === true)
  check('非法插件行预设判 broken', afterBroken.list().presets.find((row) => row.id === 'broken-row')?.broken?.includes('具名插件行') === true)

  let mountBroken = false
  try {
    afterBroken.mount('s1', 'broken-missing')
  } catch (error) {
    mountBroken = error?.code === 'agent-preset-broken'
  }
  check('mount 拒绝 broken 预设', mountBroken)
  let selectBroken = false
  try {
    afterBroken.select('s1', 'broken-missing')
  } catch (error) {
    selectBroken = error?.code === 'agent-preset-broken'
  }
  check('select 拒绝 broken 预设', selectBroken)
  check('configOf(broken) 返回 undefined', afterBroken.configOf('broken-missing') === undefined)
  check('configOf(未知) 返回 undefined', afterBroken.configOf('nope') === undefined)

  const roots = afterBroken.rootsInfo()
  same('roots 覆盖 user / builtin', roots.map((root) => root.label), ['user', 'builtin'])
  check('roots 报告 broken 数量', roots.find((root) => root.label === 'user')?.broken === 3, JSON.stringify(roots))
  check('authorable 为 true', afterBroken.authorable() === true)
  const mounted = afterBroken.mount('s1', 'official')
  check('mount 返回官方预设条目', mounted.agentPreset === 'official' && mounted.preset.format === 'cordis')
}

// ------------------------------------------------------------ D. 工作区根目录
{
  writePreset('shadowed', { composition: '- plugin: workspace\n', metadata: 'name: 工作区版本\n', root: path.join(workspaceRoot, 'agent-presets') })
  writePreset('shadowed', { composition: '- plugin: user\n', metadata: 'name: 用户版本\n' })
  const presets = new AgentPresetService()
  presets.setWorkspaceRoots([workspaceRoot])
  const entry = presets.list().presets.find((row) => row.id === 'shadowed')
  check('工作区预设覆盖用户根', entry?.name === '工作区版本' && entry?.root === 'workspace', JSON.stringify(entry))
  check('工作区根进入 rootsInfo', presets.rootsInfo().some((root) => root.label === 'workspace' && root.presets >= 1))
}

// ------------------------------------------------------- E. 运行时硬边界
{
  const TOOLS = [
    { name: 'read_file', description: '读', inputSchema: {} },
    { name: 'write_file', description: '写', inputSchema: {} },
    { name: 'exec', description: '执行', inputSchema: {} },
  ]
  const presets = new AgentPresetService()
  presets.copy('default', 'guard-deny', '拒绝写')
  presets.update('guard-deny', { config: { tools: { deny: ['write_file'] } } })
  presets.copy('default', 'guard-allow', '只读')
  presets.update('guard-allow', { config: { tools: { allow: ['read_file'] } } })
  presets.copy('default', 'limited', '回合上限')
  presets.update('limited', { config: { limits: { maxTurns: 1 } } })

  let seenTools = []
  const executor = {
    async *chatStream(request) {
      seenTools = (request.tools ?? []).map((tool) => tool.name)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '好的' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '好的' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const enhancements = {
    toolList: () => TOOLS,
    agentPreset: (sessionId) => presets.promptOf(sessions.agentPresetOf(sessionId)),
    agentPresetConfig: (sessionId) => presets.configOf(sessions.agentPresetOf(sessionId)),
    skillsPrompt: () => '',
    memoryPrompt: () => '',
    botPrompt: () => '',
    routeSelection: ({ primary }) => primary,
    tools: { run: async () => ({ content: 'ok', isError: false }) },
  }
  const sessions = new SessionService(executor, enhancements)
  const waitFor = async (predicate, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return true
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return false
  }

  const denySession = sessions.create({ title: 'deny' }).sessionId
  sessions.setAgentPreset(denySession, 'guard-deny')
  sessions.prompt(denySession, { content: [{ type: 'text', text: '开始' }], provider: 'test', model: 'test' })
  await waitFor(() => sessions.history(denySession, { limit: 1 }).events.length > 0)
  same('tools.deny 从模型工具面移除', seenTools, ['read_file', 'exec'])

  const allowSession = sessions.create({ title: 'allow' }).sessionId
  sessions.setAgentPreset(allowSession, 'guard-allow')
  sessions.prompt(allowSession, { content: [{ type: 'text', text: '开始' }], provider: 'test', model: 'test' })
  await waitFor(() => sessions.history(allowSession, { limit: 1 }).events.length > 0)
  same('tools.allow 只保留白名单', seenTools, ['read_file'])

  const limitedSession = sessions.create({ title: 'limited' }).sessionId
  sessions.setAgentPreset(limitedSession, 'limited')
  sessions.prompt(limitedSession, { content: [{ type: 'text', text: '第一回合' }], provider: 'test', model: 'test' })
  await waitFor(() => sessions.history(limitedSession, { limit: 1 }).events.length > 0)
  const eventsAfterFirst = sessions.history(limitedSession, { limit: 1 }).events.length
  sessions.prompt(limitedSession, { content: [{ type: 'text', text: '第二回合' }], provider: 'test', model: 'test' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('limits.maxTurns 阻止超额回合', sessions.history(limitedSession, { limit: 1 }).events.length === eventsAfterFirst)
  check('限额失败后会话回到 idle', sessions.stateOf(limitedSession) === 'idle', sessions.stateOf(limitedSession))
}

// ------------------------------------------------------- F. RPC 接线
{
  const presets = new AgentPresetService()
  presets.copy('default', 'rpc-a', 'RPC 预设')
  const sessions = new SessionService(
    { async *chatStream() { yield { type: 'finish', reason: { kind: 'stop' } } } },
    {
      toolList: () => [],
      agentPreset: () => undefined,
      skillsPrompt: () => '',
      memoryPrompt: () => '',
      botPrompt: () => '',
      routeSelection: ({ primary }) => primary,
      tools: { run: async () => ({ content: 'ok', isError: false }) },
    },
  )
  const settingsValues = new Map([['agent-presets', { default: 'default' }]])
  const settingsStub = {
    value: (ns) => settingsValues.get(ns) ?? {},
    update: (ns, patch) => {
      settingsValues.set(ns, { ...(settingsValues.get(ns) ?? {}), ...patch })
      return {}
    },
    list: () => ({ items: [] }),
    record: () => undefined,
  }
  const stub = new Proxy({}, { get: () => settingsStub })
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

  const updated = await dispatch('agentPreset.update', { agentPreset: 'rpc-a', config: { limits: { maxTurns: 4 } } })
  check('RPC update 透传 config', updated.ok === true && presets.configOf('rpc-a')?.limits?.maxTurns === 4, JSON.stringify(updated))
  const resolved = await dispatch('agentPreset.resolve', { agentPreset: 'rpc-a' })
  check('RPC resolve 返回配置', resolved.ok === true && resolved.value?.config?.limits?.maxTurns === 4, JSON.stringify(resolved.value))
  const roots = await dispatch('agentPreset.roots', {})
  check('RPC roots 返回根目录', roots.ok === true && Array.isArray(roots.value?.roots) && roots.value.roots.length >= 2, JSON.stringify(roots.value))
  const authorable = await dispatch('agentPreset.authorable', {})
  check('RPC authorable 为 true', authorable.ok === true && authorable.value?.authorable === true)
  const configured = await dispatch('agentPreset.config', { agentPreset: 'rpc-a' })
  check('RPC config 返回运行时配置', configured.ok === true && configured.value?.config?.limits?.maxTurns === 4, JSON.stringify(configured.value))

  const parent = sessions.create({ title: 'parent' }).sessionId
  sessions.setAgentPreset(parent, 'rpc-a')
  const child = sessions.create({ title: 'child' }).sessionId
  const composed = await dispatch('agentPreset.composeFrom', { parentSessionId: parent, sessionId: child })
  check('composeFrom 继承父会话预设', composed.ok === true && composed.value?.agentPreset === 'rpc-a' && sessions.agentPresetOf(child) === 'rpc-a', JSON.stringify(composed.value))
  const recomposed = await dispatch('agentPreset.recompose', { sessionId: child, agentPreset: 'default' })
  check('recompose 空白会话可切换', recomposed.ok === true && sessions.agentPresetOf(child) === 'default', JSON.stringify(recomposed))
  sessions.appendExternal(child, 'note', { text: '已有消息' })
  const locked = await dispatch('agentPreset.recompose', { sessionId: child, agentPreset: 'rpc-a' })
  check('recompose 有消息的会话被锁定', locked.ok === false && locked.error?.code === 'agent-preset-locked', JSON.stringify(locked))
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)