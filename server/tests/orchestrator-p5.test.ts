import { describe, expect, it } from 'vitest'
import { parseOrchestrationOutput, runOrchestration } from '../src/services/orchestrator.js'

describe('编排器 P5-1：记忆 / 产物 / 预算', () => {
  it('解析 [memory] 与内联 / 围栏产物', () => {
    const parsed = parseOrchestrationOutput(
      ['[memory] 用户偏好中文', '[artifact:plan] {"steps":["a","b"]}', '[artifact:json]', '```json', '{"ok":true}', '```'].join('\n'),
      '研究员',
      1,
    )
    expect(parsed.memory).toEqual(['用户偏好中文'])
    expect(parsed.artifacts).toHaveLength(2)
    expect(parsed.artifacts[0]).toMatchObject({ name: 'plan', value: { steps: ['a', 'b'] }, role: '研究员', round: 1 })
    expect(parsed.artifacts[1]).toMatchObject({ name: 'json', value: { ok: true } })
  })

  it('共享记忆进入下一轮，产物可被回调消费', async () => {
    const seen: string[][] = []
    const artifacts: string[] = []
    const result = await runOrchestration({
      task: '写方案',
      roles: [
        { name: '研究员', prompt: '调研' },
        { name: '审查员', prompt: '审查' },
      ],
      maxRounds: 2,
      runner: async ({ role, memory }) => {
        seen.push(memory)
        if (role.name === '研究员') return '[memory] 预算 100\n[artifact:outline] {"sections":2}'
        return '审查通过\n[done]'
      },
      onArtifact: (artifact) => artifacts.push(artifact.name),
    })
    expect(result.status).toBe('finished')
    expect(result.rounds).toBe(1)
    expect(result.memory).toEqual(['预算 100'])
    expect(result.artifacts.outline).toEqual({ sections: 2 })
    expect(seen[1]).toEqual(['预算 100'])
    expect(artifacts).toEqual(['outline'])
  })

  it('角色工具面透传给 runner', async () => {
    const tools: Array<string[] | undefined> = []
    await runOrchestration({
      task: 't',
      roles: [
        { name: 'a', prompt: 'A', tools: ['search'] },
        { name: 'b', prompt: 'B' },
      ],
      maxRounds: 1,
      runner: async ({ role }) => {
        tools.push(role.tools)
        return '[done]'
      },
    })
    expect(tools[0]).toEqual(['search'])
    expect(tools[1]).toBeUndefined()
  })

  it('token 预算在下一个角色前拦截', async () => {
    let calls = 0
    const result = await runOrchestration({
      task: 't',
      roles: [
        { name: 'a', prompt: 'A' },
        { name: 'b', prompt: 'B' },
      ],
      maxRounds: 2,
      budget: { maxTokens: 100 },
      runner: async () => {
        calls += 1
        return { text: '继续', tokens: 60, cost: 0.01 }
      },
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBe('编排预算已用尽')
    expect(result.usage).toMatchObject({ tokens: 120, maxTokens: 100, exceeded: true })
    expect(calls).toBe(2)
  })

  it('成本预算同样拦截', async () => {
    const result = await runOrchestration({
      task: 't',
      roles: [{ name: 'a', prompt: 'A' }],
      maxRounds: 2,
      budget: { maxCostUsd: 0.015 },
      runner: async () => ({ text: 'x', tokens: 1, cost: 0.01 }),
    })
    expect(result.status).toBe('failed')
    expect(result.usage).toMatchObject({ cost: 0.02, maxCostUsd: 0.015, exceeded: true })
  })
})