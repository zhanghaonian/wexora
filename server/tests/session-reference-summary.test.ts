import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { buildSessionReferenceExcerpt } from '../src/services/session-reference.js'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-sessref-data-'))
process.env.WEXORA_SERVER_DATA = dataDir

const { SessionService } = await import('../src/services/sessions.js')
const { chatProtocolMethods } = await import('../src/methods/chatProtocol.js')
import type { LlmChunk, SessionEnhancements } from '../src/services/sessions.js'

afterAll(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch {
    /* 容错 */
  }
})

function textChunks(text: string): LlmChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('会话引用摘要纯函数 buildSessionReferenceExcerpt', () => {
  it('包含标题/目录、历史摘要、早期+近期诉求脉络与最近结论，相邻重复「继续」去重', () => {
    const out = buildSessionReferenceExcerpt({
      sessionId: 's-old',
      title: '支付网关重构',
      cwd: 'D:\\pay',
      historySummary: '已完成渠道 A 对接，剩余对账模块。',
      messages: [
        { role: 'user', content: '最初要把支付网关重构成插件化' },
        { role: 'user', content: '继续' },
        { role: 'user', content: '继续' },
        { role: 'assistant', content: '中途进展汇报：正在写适配器骨架，还没写完' },
        { role: 'user', content: '接着处理渠道 B 退款' },
        { role: 'user', content: '再补上对账任务' },
        { role: 'assistant', content: '最终方案结论：采用策略模式 + 统一回调签名，代码已合入 payment/adapter.ts。' },
        { role: 'assistant', content: '补充结论：对账任务放在 ledger/reconcile.ts，已加单测。' },
      ],
    })
    expect(out).toContain('标题：支付网关重构')
    expect(out).toContain('工作目录：D:\\pay')
    expect(out).toContain('【历史压缩摘要】\n已完成渠道 A 对接，剩余对账模块。')
    expect(out).toContain('早期目标：\n- 最初要把支付网关重构成插件化')
    expect(out).toContain('【最近结论】')
    expect(out).toContain('对账任务放在 ledger/reconcile.ts')
    expect(out).not.toContain('正在写适配器骨架') // 中间过程不塞进摘要
    // 相邻重复「继续」只保留一条
    expect(out.match(/- 继续/g)).toHaveLength(1)
  })

  it('超出 maxChars 时干净截断并附标记，空会话返回空串', () => {
    const longText = '很长的内容'.repeat(500)
    const out = buildSessionReferenceExcerpt(
      {
        sessionId: 's1',
        title: '长会话',
        messages: [
          { role: 'user', content: longText },
          { role: 'assistant', content: longText },
        ],
      },
      600,
    )
    expect(out.length).toBeLessThanOrEqual(600)
    expect(out).toContain('摘要已截断')
    expect(buildSessionReferenceExcerpt({ sessionId: 's2', messages: [] })).toBe('')
  })
})

describe('@ 候选 RPC 契约与真实 prompt 摘要注入', () => {
  it('sessionReferenceResolver/candidates 与 fileReferences/list 严格匹配官方 Zod 字段契约', async () => {
    const sessions = new SessionService({ async *chatStream() {} } as never, {
      skillsPrompt: () => '',
      agentPreset: () => undefined,
      toolList: () => [],
      tools: { run: async () => ({ content: 'OK' }) },
    } as unknown as SessionEnhancements, () => ({ provider: 'test', model: 'm' }))

    const cur = sessions.create({ title: '当前会话：大纲开发' }).sessionId
    const other = sessions.create({ title: '历史会话：渲染对标报告', cwd: dataDir }).sessionId
    sessions.create({ title: '另一个：费用报销' })

    const methods = chatProtocolMethods({ sessions }) as Record<string, (p: unknown) => Promise<unknown>>
    const candidates = (await methods['sessionReferenceResolver/candidates']!({
      args: { agentId: cur, query: '渲染' },
    })) as Array<Record<string, unknown>>

    expect(candidates).toHaveLength(1)
    const c = candidates[0]!
    // 官方 result$schema 的 exact 5 字段（mode strict，绝不可多带字段）
    const allowedKeys = new Set(['mention', 'sessionId', 'label', 'cwd', 'createdAt'])
    for (const key of Object.keys(c)) expect(allowedKeys.has(key)).toBe(true)
    expect(c.sessionId).toBe(other)
    expect(c.label).toBe('历史会话：渲染对标报告')
    expect(typeof c.createdAt).toBe('number')
    expect(c.mention).toBe(`@[历史会话：渲染对标报告](dsh-session:${Buffer.from(JSON.stringify(other), 'utf8').toString('base64url')})`)

    // 不过滤时不包含当前会话自己
    const all = (await methods['sessionReferenceResolver/candidates']!({ args: { agentId: cur, query: '' } })) as Array<{ sessionId: string }>
    expect(all.every((x) => x.sessionId !== cur)).toBe(true)

    // fileReferences/list 只回 { path, kind: 'file'|'directory' }
    fs.writeFileSync(path.join(dataDir, 'readme-demo.txt'), 'hi')
    const files = (await methods['fileReferences/list']!({ args: { agentId: other, query: 'readme' } })) as Array<Record<string, unknown>>
    expect(files.length).toBeGreaterThanOrEqual(1)
    for (const f of files) {
      expect(Object.keys(f).sort()).toEqual(['kind', 'path'])
      expect(f.kind === 'file' || f.kind === 'directory').toBe(true)
    }
  })

  it('真实 session.prompt 带 @[label](dsh-session:...) 时，模型收到的用户消息附带结构化会话摘要', async () => {
    const seenUserTexts: string[] = []
    const executor = {
      async *chatStream(req: { messages: Array<{ role: string; content?: unknown }> }): AsyncGenerator<LlmChunk> {
        const last = req.messages.at(-1)
        if (last && typeof last.content === 'string') seenUserTexts.push(last.content)
        yield* textChunks('已参考旧会话结论继续修改。')
      },
    }
    const enhancements: SessionEnhancements = {
      skillsPrompt: () => '',
      agentPreset: () => undefined,
      toolList: () => [],
      tools: { run: async () => ({ content: 'OK' }) },
    }
    const sessions = new SessionService(executor as never, enhancements, () => ({ provider: 'test', model: 'test-model' }))
    try {
      const old = sessions.create({ title: '历史支付网关结论', cwd: dataDir }).sessionId
      await sessions.prompt(old, { mode: 'queue', content: [{ type: 'text', text: '网关改成插件化方案' }] })
      await waitFor(() => {
        const r = (sessions as unknown as { record: (id: string) => { running: boolean } }).record(old)
        return !r.running
      })

      const cur = sessions.create({ title: '当前开发', cwd: dataDir }).sessionId
      const uri = `dsh-session:${Buffer.from(JSON.stringify(old), 'utf8').toString('base64url')}`
      const beforeCalls = seenUserTexts.length
      await sessions.prompt(cur, {
        mode: 'queue',
        content: [{ type: 'text', text: `请接着这个方案做：@[历史支付网关结论](${uri})` }],
      })
      await waitFor(() => {
        const r = (sessions as unknown as { record: (id: string) => { running: boolean } }).record(cur)
        return !r.running
      })

      expect(seenUserTexts.length).toBeGreaterThan(beforeCalls)
      const sent = seenUserTexts.at(-1)!
      expect(sent).toContain('--- 引用历史会话摘要 ---')
      expect(sent).toContain('标题：历史支付网关结论')
      expect(sent).toContain('网关改成插件化方案')
      expect(sent).toContain('已参考旧会话结论继续修改。')
    } finally {
      const s = sessions as unknown as { running?: Map<string, AbortController> }
      s.running?.forEach((c) => c.abort())
    }
  }, 20_000)
})
