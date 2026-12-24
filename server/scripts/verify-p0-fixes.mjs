/**
 * P0 修复回归：steer 打断、队列帧、job_start 工作区边界、子代理访问模式。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p0-fixes.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p0-fixes-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))
const { eventBus } = await import(moduleURL('dist/services/events.js'))
const { ToolRegistry } = await import(moduleURL('dist/tools/registry.js'))
const { runWithAccessModeSession, setSessionAccessMode, getSessionAccessMode } = await import(
  moduleURL('dist/services/toolPermissions.js')
)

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

function enhancements(toolList = () => []) {
  return {
    toolList,
    agentPreset: () => undefined,
    skillsPrompt: () => '',
    memoryPrompt: () => '',
    botPrompt: () => '',
    routeSelection: ({ primary }) => primary,
    tools: { run: async () => ({ content: 'ok', isError: false }) },
  }
}

async function waitFor(predicate, timeoutMs = 5_000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return false
}

// ---------------------------------------------------------------- steer 打断

{
  let calls = 0
  const executor = {
    async *chatStream(request) {
      calls += 1
      const call = calls
      for (const chunk of textChunk(call === 1 ? '第一轮' : '第二轮')) yield chunk
      if (call === 1) {
        // 第一轮挂住，直到被 abort。
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 5_000)
          request.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            resolve()
          })
        })
        if (request.signal?.aborted === true) return
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const service = new SessionService(executor, enhancements())
  const { sessionId } = service.create({ title: 'steer' })
  const first = service.prompt(sessionId, {
    content: [{ type: 'text', text: '第一轮' }],
    provider: 'test',
    model: 'test',
  })
  await waitFor(() => service.record(sessionId).running === true)
  const second = service.prompt(sessionId, {
    mode: 'steer',
    content: [{ type: 'text', text: '插话' }],
    provider: 'test',
    model: 'test',
  })
  await Promise.all([first, second])
  const ended = await waitFor(() => service.record(sessionId).running !== true, 8_000)
  const events = service.record(sessionId).events
  const aborted = events.some(
    (event) => event.type === 'turn/end' && event.data?.reason?.kind === 'aborted',
  )
  check('steer 打断在途回合', ended && aborted, `aborted=${aborted}`)
  check('steer 后新回合执行', calls >= 2, `calls=${calls}`)
}

// ---------------------------------------------------------------- 队列帧

{
  const service = new SessionService(
    {
      async *chatStream() {
        await new Promise((resolve) => setTimeout(resolve, 200))
        for (const chunk of textChunk('完成')) yield chunk
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  const { sessionId } = service.create({ title: 'queue-frame' })
  const frames = []
  const unsubscribe = eventBus.subscribe('mux', (frame) => {
    if (frame.method === 'session/queue') frames.push(frame.payload)
  })
  const first = service.prompt(sessionId, {
    content: [{ type: 'text', text: '长任务' }],
    provider: 'test',
    model: 'test',
  })
  await waitFor(() => service.record(sessionId).running === true)
  const queued = service.prompt(sessionId, {
    content: [{ type: 'text', text: '排队消息' }],
    provider: 'test',
    model: 'test',
  })
  await queued
  const sawQueued = frames.some((payload) => payload.items.length === 1)
  check('入队后推送 session/queue 帧', sawQueued, `frames=${frames.length}`)
  const itemId = frames.at(-1)?.items?.[0]?.id
  const item = frames.at(-1)?.items?.[0]
  check('队列帧带 message.id', typeof itemId === 'string' && itemId.length > 0, `itemId=${itemId}`)
  check(
    '队列帧符合框架 messageSchema',
    item?.message?.role === 'user' && Array.isArray(item?.message?.content) && item?.message?.source?.kind === 'user',
    JSON.stringify(item?.message).slice(0, 120),
  )
  service.queueRemove(sessionId, itemId)
  const sawRemoved = frames.some((payload) => payload.items.length === 0)
  check('撤回后推送空队列帧', sawRemoved)
  unsubscribe()
  await first
}

// ------------------------------------------------------- job_start 工作区边界

{
  const registry = new ToolRegistry()
  setSessionAccessMode('p0-job', 'danger-full-access')
  const result = await runWithAccessModeSession('p0-job', () =>
    registry.run('job_start', { command: 'echo hi', cwd: '..' }),
  )
  check('job_start 拒绝工作区外 cwd', result.isError === true, String(result.content).slice(0, 80))
}

// ------------------------------------------------------- 子代理访问模式继承

{
  const { SubagentService } = await import(moduleURL('dist/services/subagents.js'))
  const service = new SessionService(
    {
      async *chatStream() {
        for (const chunk of textChunk('子代理完成')) yield chunk
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    enhancements(),
  )
  const { sessionId: parent } = service.create({ title: 'parent' })
  setSessionAccessMode(parent, 'read-only')
  const subagents = new SubagentService(service)
  const result = await subagents.runAndWait(parent, '只读任务', {
    selection: { provider: 'test', model: 'test' },
  })
  check(
    '子代理继承父会话 read-only',
    getSessionAccessMode(result.childSessionId) === 'read-only',
    `mode=${getSessionAccessMode(result.childSessionId)}`,
  )
  subagents.dispose()
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)