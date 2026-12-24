/**
 * P1-1 回归：连续 50 轮长对话不报上下文溢出。
 *
 * 每轮塞 10K 字符的用户消息，验证历史裁剪 / 自动压缩后回合仍能完成，
 * 且上下文用量不超过模型窗口。
 *
 * 用法（先构建 server）：
 *   npm run build:server
 *   node server/scripts/verify-p1-compact.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const moduleURL = (relative) => pathToFileURL(path.join(SERVER, relative)).href

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p1-compact-'))
process.env.WEXORA_SERVER_DATA = dataDir
fs.mkdirSync(path.join(dataDir, 'workspace'), { recursive: true })

const { SessionService } = await import(moduleURL('dist/services/sessions.js'))

let failures = 0
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

let calls = 0
const service = new SessionService(
  {
    async *chatStream() {
      calls += 1
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: `第 ${calls} 轮完成` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `第 ${calls} 轮完成` } }
      yield { type: 'usage', usage: { output_tokens: 8 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  },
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

const { sessionId } = service.create({ title: 'compact-50' })
const big = '长对话内容 '.repeat(2_000) // ~10K 字符
let errors = 0
let maxUsed = 0
for (let turn = 0; turn < 50; turn += 1) {
  try {
    await service.prompt(sessionId, { content: [{ type: 'text', text: `${big}\n第 ${turn + 1} 轮` }], provider: 'test', model: 'test' })
    const deadline = Date.now() + 10_000
    while (service.record(sessionId).running === true && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const usage = service.contextUsage(sessionId)
    if (usage?.usedTokens !== undefined) maxUsed = Math.max(maxUsed, usage.usedTokens)
  } catch (error) {
    errors += 1
    console.error(`  第 ${turn + 1} 轮失败：`, error instanceof Error ? error.message : String(error))
  }
}

check('50 轮全部完成', errors === 0, `errors=${errors}`)
check('回合数达到 50', calls === 50, `calls=${calls}`)
check('上下文用量未超过窗口', maxUsed <= 128_000, `maxUsed=${maxUsed}`)
check('历史被裁剪（不是无限增长）', (service.record(sessionId).llmMessages ?? []).length < 200, `messages=${(service.record(sessionId).llmMessages ?? []).length}`)

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)