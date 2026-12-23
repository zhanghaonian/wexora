/**
 * 接线验证（writeScope / 任务中心 / 资源回执 / 提示词库绑定）。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-wiring.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-wiring-'))
process.env.WEXORA_SERVER_DATA = tmp

const load = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// ---------------------------------------------------------------- writeScope
try {
  const { ToolRegistry, runWithToolRoot, runWithWriteScope } = await load('tools/registry.js')
  const { grantApproval } = await load('services/toolPermissions.js')
  const workspace = path.join(tmp, 'workspace')
  const allowed = path.join(workspace, 'allowed')
  const deniedDir = path.join(workspace, 'denied')
  fs.mkdirSync(allowed, { recursive: true })
  fs.mkdirSync(deniedDir, { recursive: true })
  const registry = new ToolRegistry(
    { buildPrompt: () => '', allowedToolsFor: () => ({ constrained: false, allowed: [], declared: [] }) },
    { list: () => [] },
    { list: () => ({ jobs: [] }) },
    { list: () => ({ workflows: [] }) },
  )
  grantApproval('write_file')
  const inside = await runWithWriteScope([allowed], () =>
    runWithToolRoot(workspace, () => registry.run('write_file', { path: 'allowed/a.txt', content: 'x' })),
  )
  check('接线 writeScope 允许范围内', inside.isError !== true, JSON.stringify(inside))
  // 路径在工作区内、但不在写范围内 → WRITE_OUT_OF_SCOPE（不是 PATH_OUT_OF_BOUNDS）。
  const denied = await runWithWriteScope([allowed], () =>
    runWithToolRoot(workspace, () => registry.run('write_file', { path: path.join(deniedDir, 'b.txt'), content: 'x' })),
  )
  check('接线 writeScope 拒绝越界', denied.isError === true && denied.error?.code === 'WRITE_OUT_OF_SCOPE', JSON.stringify(denied))
} catch (error) {
  check('接线 writeScope', false, String(error))
}

// ---------------------------------------------------------------- 任务中心
try {
  const { TaskCenter } = await load('services/taskCenter.js')
  const { JobService } = await load('services/jobs.js')
  const center = new TaskCenter()
  const jobs = new JobService(2)
  jobs.setTaskCenter(center)
  const job = jobs.start(process.execPath, tmp, { name: 'wiring-job' })
  const listed = center.list({ kind: ['job'] })
  check('接线 job 登记任务', listed.items.some((item) => item.id === `job:${job.id}`), JSON.stringify(listed.items))
  for (let i = 0; i < 100; i += 1) {
    if (jobs.list(true).jobs.find((item) => item.id === job.id)?.status !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const done = center.list({ kind: ['job'] }).items.find((item) => item.id === `job:${job.id}`)
  check('接线 job 完成同步', done?.status === 'completed', JSON.stringify(done))
} catch (error) {
  check('接线 任务中心', false, String(error))
}

// ---------------------------------------------------------------- 资源回执
try {
  const { ResourceRegistry } = await load('services/resourceRegistry.js')
  const { SkillService } = await load('services/skills.js')
  const registry = new ResourceRegistry()
  const skills = new SkillService()
  skills.setResourceRegistry(registry)
  const skill = skills.create({ name: 'wiring-skill', instruction: '测试技能' })
  const receipt = registry.get(`skill:${skill.id}`)
  check('接线 skill 登记回执', receipt.kind === 'skill' && receipt.version === '0.0.0', JSON.stringify(receipt))
  skills.update(skill.id, { instruction: '改过的技能' })
  const updated = registry.get(`skill:${skill.id}`)
  check('接线 skill 更新回执', updated.status === 'updated', JSON.stringify(updated))
  skills.remove(skill.id)
  check('接线 skill 删除回执', registry.list('skill').total === 0, String(registry.list('skill').total))
} catch (error) {
  check('接线 资源回执', false, String(error))
}

// ---------------------------------------------------------------- 提示词库绑定
try {
  const { PromptLibrary } = await load('services/promptLibrary.js')
  const { SessionService } = await load('services/sessions.js')
  const library = new PromptLibrary()
  const pack = library.create({ name: '绑定测试', layers: { system: '包内系统提示' } })
  library.publish(pack.id)

  const captured = []
  const executor = {
    async *chatStream(request) {
      captured.push(request)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const service = new SessionService(
    executor,
    { skillsPrompt: () => '', agentPreset: () => '预设提示', toolList: () => [], tools: { run: async () => ({ content: '' }) } },
    () => ({ provider: 'openai', model: 'gpt-4o' }),
  )
  service.setPromptPackProvider((id) => {
    const found = library.get(id)
    if (found.status !== 'published') return undefined
    return found.versions.find((item) => item.version === found.currentVersion)?.layers
  })
  const session = service.create({ title: '绑定', workspaceId: 'default' })
  const sessionId = session.sessionId
  service.selectModel(sessionId, 'openai', 'gpt-4o')
  service.bindPromptPack(sessionId, pack.id)
  await service.prompt(sessionId, { content: [{ type: 'text', text: '你好' }] })
  for (let i = 0; i < 200; i += 1) {
    if (service.stateOf(sessionId) !== 'running') break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const system = captured[0]?.messages?.find((message) => message.role === 'system')?.content ?? ''
  check('接线 提示词包生效', system.includes('包内系统提示'), system.slice(0, 120))
  check('接线 提示词包替换预设', !system.includes('预设提示'), system.slice(0, 120))
} catch (error) {
  check('接线 提示词库绑定', false, String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
