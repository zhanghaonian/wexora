/**
 * P3 修复回归：会话分支 atSeq、编辑卡 diff、审批卡 diff、计划问答。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p3-fixes.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p3-fixes-'))
process.env.WEXORA_SERVER_DATA = dataDir
const workspace = path.join(dataDir, 'workspace')
fs.mkdirSync(workspace, { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { PlanService } = await import(moduleURL('dist/services/plans.js'))
const { eventBus } = await import(moduleURL('dist/services/events.js'))
const { ToolRegistry, runWithToolRoot } = await import(moduleURL('dist/tools/registry.js'))
const { runWithAccessModeSession, setSessionAccessMode } = await import(
  moduleURL('dist/services/toolPermissions.js')
)

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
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

// ------------------------------------------------- 会话分支 atSeq（P3-40）

{
  const service = new SessionService(
    {
      async *chatStream() {
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  const { sessionId } = service.create({ title: 'branch' })
  // 追加三条事件，分叉点取中间那条。
  const record = service.record(sessionId)
  const seqs = []
  for (const text of ['第一条', '第二条', '第三条']) {
    const event = service.appendExternal(sessionId, 'user/message', { text })
    seqs.push(event.seq)
  }
  const forked = service.forkAt(sessionId, seqs[1])
  const child = service.record(forked.sessionId)
  check('forkAt 只继承分叉点之前的事件', child.events.length === 2, `events=${child.events.length}`)
  check('forkAt 记录父会话与分叉点', child.parentSessionId === sessionId && child.forkPointSeq === seqs[1])
  check('forkAt 标题带分支标记', child.title.includes('分支'), child.title)
  void record
}

// ------------------------------------------------- 编辑卡 diff（P3-42）

{
  const registry = new ToolRegistry()
  setSessionAccessMode('p3', 'danger-full-access')
  const run = (name, args) =>
    runWithAccessModeSession('p3', () => runWithToolRoot(workspace, () => registry.run(name, args)))
  fs.writeFileSync(path.join(workspace, 'edit-me.txt'), 'old line\n', 'utf8')
  // G-5 读前写护栏：未在当前会话观测过的文件拒绝 edit_file，先 read_file。
  await run('read_file', { path: 'edit-me.txt' })
  const edited = await run('edit_file', { path: 'edit-me.txt', old_string: 'old line', new_string: 'new line' })
  check('edit_file 结果带 diff', String(edited.content).includes('-old line') && String(edited.content).includes('+new line'), String(edited.content).slice(0, 80))
  check('edit_file output 带 diff 字段', typeof edited.output?.diff === 'string')
  const written = await run('write_file', { path: 'write-me.txt', content: 'hello\n' })
  check('write_file 新建文件带 diff', String(written.content).includes('+hello'), String(written.content).slice(0, 80))
}

// ------------------------------------------------- 审批卡 diff（P3-38）

{
  const plans = new PlanService()
  const frames = []
  const unsubscribe = eventBus.subscribe('mux', (frame) => {
    if (frame.method === 'approval/requested') frames.push(frame.payload)
  })
  plans.requestApproval({
    sessionId: 's-p3-approval',
    toolName: 'edit_file',
    reason: '编辑工作区文件',
    diff: '--- before\n+++ after\n@@ -1 +1 @@\n-old\n+new',
    effects: ['edit-file'],
    risk: { risk: 'medium', reason: '修改文件' },
  })
  const frame = frames.at(-1)
  check('审批帧带 diff', typeof frame?.reason === 'string' && frame.reason.includes('-old') && frame.reason.includes('+new'), String(frame?.reason).slice(0, 100))
  check('审批帧带影响面与风险', String(frame?.reason).includes('影响：edit-file') && String(frame?.reason).includes('风险：medium'))
  unsubscribe()
}

// ------------------------------------------------- 计划问答（P3-39）

{
  // plan_mode 现在会发 question/requested 帧。这里只验证帧形状，不回答。
  const frames = []
  const unsubscribe = eventBus.subscribe('mux', (frame) => {
    if (frame.method === 'question/requested') frames.push(frame.payload)
  })
  const { questionService } = await import(moduleURL('dist/services/questions.js'))
  const pending = questionService.ask('s-p3-plan', [
    {
      id: 'plan-approval',
      question: '批准计划「测试」？',
      options: [{ label: '批准并执行' }, { label: '拒绝' }],
    },
  ])
  await new Promise((resolve) => setTimeout(resolve, 50))
  const frame = frames.at(-1)
  check('计划审批发问答帧', frame?.questions?.[0]?.question.includes('批准计划'), JSON.stringify(frame?.questions?.[0]?.question))
  check('计划审批选项完整', frame?.questions?.[0]?.options?.length === 2)
  questionService.cancel('s-p3-plan')
  await pending.catch(() => undefined)
  unsubscribe()
}

// ------------------------------------------------- 导出含图片（P3-3）

{
  const service = new SessionService(
    {
      async *chatStream() {
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  const { sessionId } = service.create({ title: 'export-images' })
  service.attachment(sessionId, { name: 'shot.png', mimeType: 'image/png', data: 'aGVsbG8=' })
  const exported = service.export(sessionId, 'markdown')
  check('导出 Markdown 含图片 data URL', exported.text.includes('data:image/png;base64,'), exported.text.slice(0, 100))
  check('导出文件名是 .md', exported.filename.endsWith('.md'), exported.filename)
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)