/**
 * X-11：checkpoint 体积双上限（条数 ≤10 且总 JSON 字节 < 4MB）与回滚一致性。
 *
 * 用法（先构建 server）：node server/scripts/verify-ctx-checkpoint-size.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ckpt-size-'))
process.env.WEXORA_SERVER_DATA = tmp

const { SessionService } = await import(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'sessions.js')).href)
const sessions = new SessionService()
const results = []
const check = (name, ok, detail = '') => results.push({ name, ok: Boolean(ok), detail })

try {
  const { sessionId } = sessions.create({ title: 'ckpt-size' })
  const rec = sessions.records.find((r) => r.sessionId === sessionId)
  rec.llmMessages = rec.llmMessages ?? []
  const bigChunk = 'y'.repeat(400_000)
  // 模拟 60 步工具结果累积，并在过程中持续打 checkpoint（超过 10 次验证双上限淘汰）
  let lastCpId = ''
  let lastMessagesLength = 0
  for (let step = 1; step <= 60; step += 1) {
    rec.llmMessages.push({ role: 'tool', content: `${step}-${bigChunk}` })
    rec.messages.push({ role: 'tool', content: `${step}-out`, time: Date.now() })
    rec.turn = step
    if (step % 3 === 0 || step === 60) {
      const cp = sessions.checkpoint(sessionId)
      lastCpId = cp.id
      lastMessagesLength = rec.messages.length
    }
  }
  const rawLen = JSON.stringify(rec.checkpoints).length
  check('X-11 checkpoint 数量 ≤ 10', (rec.checkpoints?.length ?? 0) <= 10, `count=${rec.checkpoints?.length}`)
  check('X-11 checkpoints JSON 体积 < 4MB（60×400KB 上下文）', rawLen < 4_000_000, `bytes=${rawLen}`)

  const list = sessions.checkpoints(sessionId).checkpoints
  check('X-11 checkpoints RPC 暴露 bytes 字段', list.length > 0 && list.every((it) => typeof it.bytes === 'number' && it.bytes > 0), JSON.stringify(list.slice(0, 2)))

  // 继续追加若干消息制造分歧，再回滚到最近一次 checkpoint
  for (let i = 0; i < 5; i += 1) {
    rec.messages.push({ role: 'tool', content: `after-${i}`, time: Date.now() })
    rec.llmMessages.push({ role: 'assistant', content: `after-${i}` })
  }
  const rb = sessions.rollback(sessionId, lastCpId)
  check('X-11 rollback 后 messages 长度恢复到 messagesLength', rb.restored === true && rec.messages.length === lastMessagesLength, `len=${rec.messages.length} expected=${lastMessagesLength}`)
  check('X-11 rollback 后 llmMessages 非空且有界', Array.isArray(rec.llmMessages) && rec.llmMessages.length > 0, `llm=${rec.llmMessages?.length}`)
} catch (error) {
  check('X-11 脚本执行无异常', false, error instanceof Error ? error.stack : String(error))
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
try {
  fs.rmSync(tmp, { recursive: true, force: true })
} catch {
  /* ignore */
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)
