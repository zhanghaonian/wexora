import { describe, expect, it, vi } from 'vitest'
import {
  buildLlmMemoryExtractPrompt,
  parseLlmMemoryCandidates,
  runLlmMemoryExtraction,
} from '../src/services/memory-extract-llm.js'

describe('LLM 语义记忆提炼（纯解析与可注入执行）', () => {
  it('parseLlmMemoryCandidates 容错围栏/散文包裹/非法项过滤/条数上限与工作区降级', () => {
    const fenced = '这是结果：\n```json\n[{"text":"用户偏好用中文简洁回复","scope":"global","tags":["风格"]},{"text":"本项目包管理用 pnpm","scope":"workspace"},{"text":"用户偏好用中文简洁回复","scope":"global"}]\n```'
    expect(parseLlmMemoryCandidates(fenced, true)).toEqual([
      { text: '用户偏好用中文简洁回复', scope: 'global', tags: ['风格'] },
      { text: '本项目包管理用 pnpm', scope: 'workspace', tags: [] },
    ])
    // 无工作区时 workspace 强制降级 global
    expect(parseLlmMemoryCandidates('[{"text":"本项目部署用 make deploy","scope":"workspace"}]', false)[0]!.scope).toBe('global')
    expect(parseLlmMemoryCandidates('完全不是 JSON 的输出', true)).toEqual([])
    expect(parseLlmMemoryCandidates('[{"text":"太短"},{"text":123}]', true)).toEqual([])

    const many = JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ text: `第 ${i} 条值得记住的长期事实内容`, scope: 'global' })))
    expect(parseLlmMemoryCandidates(many, true)).toHaveLength(5)
  })

  it('buildLlmMemoryExtractPrompt 包含已有记忆列表与工作区规则', () => {
    const { system, user } = buildLlmMemoryExtractPrompt(
      [{ role: 'user', content: '以后测试统一用 pnpm test' }],
      [{ text: '已有：回复用中文', scope: 'global' }],
      true,
    )
    expect(system).toContain('scope="workspace"')
    expect(user).toContain('已有：回复用中文')
    expect(user).toContain('以后测试统一用 pnpm test')
  })

  it('runLlmMemoryExtraction 调 complete 后按作用域落库并标注 auto-llm 与 untrusted', async () => {
    const saved: Array<Record<string, unknown>> = []
    const complete = vi.fn(async () => '[{"text":"用户希望默认用中文回答技术问题","scope":"global","tags":["语言"]},{"text":"项目约定数据库迁移用 drizzle-kit","scope":"workspace","tags":["db"]}]')
    const res = await runLlmMemoryExtraction(
      {
        complete,
        listExisting: () => [{ text: '已有记忆A', scope: 'global' }],
        remember: (r) => { saved.push(r as Record<string, unknown>) },
      },
      { workspaceId: 'ws-1', messages: [{ role: 'user', content: '以后回答用中文，迁移用 drizzle-kit' }] },
    )
    expect(res.extracted).toBe(2)
    expect(complete).toHaveBeenCalledTimes(1)
    const callMeta = complete.mock.calls[0]![2]
    expect(callMeta.maxOutputTokens).toBe(1200)
    expect(callMeta.timeoutMs).toBe(30_000)

    expect(saved[0]).toMatchObject({ scope: 'global', source: 'auto-llm', untrusted: true })
    expect(saved[0]!['scopeId']).toBeUndefined()
    expect(saved[1]).toMatchObject({ scope: 'workspace', scopeId: 'ws-1', source: 'auto-llm', untrusted: true })
    expect((saved[1]!['tags'] as string[])[0]).toBe('auto-llm')
  })
})
