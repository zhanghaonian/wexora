/**
 * 会话工具循环回归测试（不连真实模型）。
 *
 * 覆盖从真实会话里定位到的三个问题：
 *   1. 模型返回空内容且没有工具调用时，回合不能静默结束（应重试一次）；
 *   2. 工具循环不设步数上限，超过旧 32 步后仍会继续执行到模型给出最终答复；
 *   3. 多行 shell 命令在 Windows 上不能静默只执行第一行。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-agent-loop.mjs
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-agent-loop-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))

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

/** 空回复一次，第二次给出最终答复。 */
function emptyThenAnswerExecutor() {
  return {
    chatStream: async function* (request) {
      const nudged = request.messages.some(
        (message) => message.role === 'user' && String(message.content).includes('上一次回复为空'),
      )
      if (!nudged) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      for (const chunk of textChunk('重试成功')) yield chunk
      yield { type: 'usage', usage: { output_tokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

/** 先连续返回 N 次工具调用，再给出最终答复；用于验证没有步数上限。 */
function toolThenAnswerExecutor(toolSteps) {
  let calls = 0
  return {
    chatStream: async function* () {
      calls += 1
      if (calls <= toolSteps) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '继续' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '继续' } }
        yield {
          type: 'tool-call-delta',
          index: 1,
          id: `call-loop-${calls}`,
          name: 'read_file',
          argumentsDelta: '{"path":"x.txt"}',
        }
        yield {
          type: 'block-end',
          index: 1,
          block: { type: 'tool-call', id: `call-loop-${calls}`, name: 'read_file', arguments: '{"path":"x.txt"}' },
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      for (const chunk of textChunk('最终答复')) yield chunk
      yield { type: 'usage', usage: { output_tokens: 3 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

async function waitForIdle(service, sessionId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  // prompt() 立即返回，回合在后台启动：先等 running 变 true，再等它收尾。
  while (Date.now() < deadline) {
    const record = service.record(sessionId)
    if (record.running === true || record.events.some((event) => event.type === 'turn/start')) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  while (Date.now() < deadline) {
    const record = service.record(sessionId)
    if (record.running !== true) return record
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('session did not become idle')
}

function assistantTexts(record) {
  return record.messages
    .filter((message) => message.role === 'assistant')
    .map((message) => String(message.content))
}

function enhancements(toolList) {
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

// ---------------------------------------------------------------- 用例 1：空回复重试

{
  const service = new SessionService(emptyThenAnswerExecutor(), enhancements(() => []))
  const { sessionId } = service.create({ title: 'empty-retry' })
  await service.prompt(sessionId, {
    content: [{ type: 'text', text: '测试空回复' }],
    provider: 'test',
    model: 'test',
  })
  const record = await waitForIdle(service, sessionId)
  const texts = assistantTexts(record)
  const events = record.events
  check('空回复后重试并给出最终答复', texts.some((text) => text.includes('重试成功')), `assistant=${JSON.stringify(texts)}`)
  check(
    '重试提示进入上下文',
    events.some(
      (event) =>
        event.type === 'assistant/chunk' &&
        event.data?.chunk?.type === 'text-delta' &&
        String(event.data.chunk.text).includes('重试成功'),
    ),
  )
  check('回合以 completed 收束', events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'))
}

// ---------------------------------------------------------------- 用例 2：无步数上限

{
  const service = new SessionService(toolThenAnswerExecutor(40), enhancements(() => [
    { name: 'read_file', description: 'read', inputSchema: { type: 'object' } },
  ]))
  const { sessionId } = service.create({ title: 'no-step-cap' })
  await service.prompt(sessionId, {
    content: [{ type: 'text', text: '测试无步数上限' }],
    provider: 'test',
    model: 'test',
  })
  const record = await waitForIdle(service, sessionId, 30_000)
  const note = record.events.find(
    (event) =>
      event.type === 'assistant/message' &&
      JSON.stringify(event.data?.message?.content).includes('已到达本轮步骤上限'),
  )
  check('超过旧 32 步后仍继续执行', (record.turnTiming?.steps ?? 0) >= 41, `steps=${record.turnTiming?.steps}`)
  check('不再发出步骤上限提示', note === undefined)
  check(
    '任务最终以 completed 收束',
    record.events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'),
  )
}

// ---------------------------------------------------------------- 用例 3：多行命令

{
  const { ToolRegistry } = await import(moduleURL('dist/tools/registry.js'))
  const { runWithAccessModeSession, setSessionAccessMode } = await import(
    moduleURL('dist/services/toolPermissions.js')
  )
  const registry = new ToolRegistry()
  setSessionAccessMode('loop-test', 'danger-full-access')
  const result = await runWithAccessModeSession('loop-test', () =>
    registry.run('run_command', { command: 'python -c "\nprint(1)\n"\necho AFTER', cwd: '.' }),
  )
  check(
    '多行命令被明确拒绝',
    result.isError === true && String(result.content).includes('Windows 的 cmd 不支持多行命令'),
    String(result.content).slice(0, 80),
  )
  // 本机没有 bash / WSL 时跳过：这是环境问题，不是代码问题。
  const bashProbe = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' })
  if (bashProbe.status === 0 && String(bashProbe.stdout).includes('ok')) {
    const bashResult = await runWithAccessModeSession('loop-test', () =>
      registry.run('run_command', { command: 'echo a\necho b', cwd: '.', shell: 'bash' }),
    )
    check(
      'shell:bash 可执行多行命令',
      bashResult.isError !== true && String(bashResult.content).includes('a') && String(bashResult.content).includes('b'),
      String(bashResult.content).replace(/\s+/g, ' ').slice(0, 80),
    )
  } else {
    console.log('— shell:bash 跳过（本机无 bash / WSL）')
  }
}

/** 只返回工具调用、不写正文，用于验证 UI 进度提示。 */
function toolOnlyExecutor() {
  let calls = 0
  return {
    chatStream: async function* () {
      calls += 1
      if (calls > 1) {
        for (const chunk of textChunk('????')) yield chunk
        yield { type: 'usage', usage: { output_tokens: 3 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: 'call-only',
        name: 'read_file',
        argumentsDelta: '{"path":"x.txt"}',
      }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: 'call-only', name: 'read_file', arguments: '{"path":"x.txt"}' },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

// ---------------------------------------------------------------- 用例 4：工具调用进度提示

{
  const service = new SessionService(toolOnlyExecutor(), enhancements(() => [
    { name: 'read_file', description: 'read', inputSchema: { type: 'object' } },
  ]))
  const { sessionId } = service.create({ title: 'tool-progress' })
  await service.prompt(sessionId, {
    content: [{ type: 'text', text: '测试进度提示' }],
    provider: 'test',
    model: 'test',
  })
  const record = await waitForIdle(service, sessionId)
  const note = record.events.find(
    (event) =>
      event.type === 'assistant/message' &&
      JSON.stringify(event.data?.message?.content).includes('正在执行：read_file'),
  )
  check('工具调用前显示进度提示', note !== undefined)
}

// ---------------------------------------------------------------- 用例 5：多模板 PPTX

{
  const { writePptx } = await import(moduleURL('dist/services/officeWrite.js'))
  const file = path.join(dataDir, 'agent-loop-test.pptx')
  writePptx(file, [
    { title: '研究助手', subtitle: '把零散证据，整理成可引用的结论' },
    { title: '核心能力', bullets: ['全网检索', '交叉验证', '结构化输出'] },
  ])
  const buffer = fs.readFileSync(file)
  check('PPTX 生成有效 ZIP 容器', buffer.subarray(0, 2).toString('latin1') === 'PK' && buffer.length > 1_000, `${buffer.length} bytes`)
}

// ---------------------------------------------------------------- 用例 5：view_image

{
  const { ToolRegistry } = await import(moduleURL('dist/tools/registry.js'))
  const { runWithAccessModeSession, setSessionAccessMode } = await import(
    moduleURL('dist/services/toolPermissions.js')
  )
  const registry = new ToolRegistry()
  setSessionAccessMode('image-test', 'danger-full-access')
  // 1x1 透明 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  fs.writeFileSync(path.join(dataDir, 'workspace', 'pixel.png'), png)
  const result = await runWithAccessModeSession('image-test', () =>
    registry.run('view_image', { path: 'pixel.png' }),
  )
  check(
    'view_image 返回图像块',
    result.isError !== true && result.image?.mimeType === 'image/png' && result.image.data.length > 0,
    String(result.content).slice(0, 80),
  )
}

// ---------------------------------------------------------------- 用例 6：路径越界

{
  const { ToolRegistry } = await import(moduleURL('dist/tools/registry.js'))
  const registry = new ToolRegistry()
  let rejected = false
  try {
    registry.resolvePath('../evil.txt')
  } catch {
    rejected = true
  }
  check('工作区外路径被拒绝', rejected)
}

// ---------------------------------------------------------------- 用例 7：多模板 PPTX

{
  const { writePptx, PPTX_THEMES } = await import(moduleURL('dist/services/pptx.js'))
  const file = path.join(dataDir, 'themes.pptx')
  writePptx(
    file,
    [
      { title: '封面', subtitle: '副标题' },
      { title: '章节', subtitle: '第一部分' },
      { title: '对比', leftTitle: 'A', left: ['x'], rightTitle: 'B', right: ['y'] },
      { title: '时间线', steps: ['一', '二', '三'] },
      { title: '谢谢', subtitle: 'Q&A' },
    ],
    'minimal',
    'training',
  )
  const buffer = fs.readFileSync(file)
  check(
    'PPTX 多模板 / 多版式生成',
    buffer.subarray(0, 2).toString('latin1') === 'PK' && buffer.length > 5_000 && Object.keys(PPTX_THEMES).length >= 10,
    `${buffer.length} bytes, ${Object.keys(PPTX_THEMES).length} themes`,
  )
}

fs.rmSync(dataDir, { recursive: true, force: true })
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
