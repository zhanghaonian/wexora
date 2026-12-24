import { describe, expect, it } from 'vitest'
import { runOrchestration } from '../src/services/orchestrator.js'

describe('多智能体编排（P4-14）', () => {
  it('空任务 / 空角色直接报错', async () => {
    await expect(
      runOrchestration({ task: '  ', roles: [{ name: 'a', prompt: 'A' }], runner: async () => 'x' }),
    ).rejects.toThrow(/task is required/)
    await expect(
      runOrchestration({ task: 't', roles: [], runner: async () => 'x' }),
    ).rejects.toThrow(/at least one role/)
  })

  it('所有角色轮转一轮后结束', async () => {
    const steps: Array<{ round: number; role: string; text: string }> = []
    const result = await runOrchestration({
      task: '任务',
      roles: [
        { name: 'a', prompt: 'A' },
        { name: 'b', prompt: 'B' },
      ],
      maxRounds: 3,
      runner: async ({ role }) => `${role.name} 的产出`,
      onStep: (step) => steps.push(step),
    })
    expect(result.status).toBe('finished')
    expect(result.rounds).toBe(3)
    expect(steps).toHaveLength(6)
    expect(result.transcript).toContain('## a（第 1 轮）')
    expect(result.transcript).toContain('b 的产出')
  })

  it('输出 [done] 立即停止', async () => {
    let calls = 0
    const result = await runOrchestration({
      task: 't',
      roles: [
        { name: 'a', prompt: 'A' },
        { name: 'b', prompt: 'B' },
      ],
      maxRounds: 5,
      runner: async ({ role }) => {
        calls += 1
        return role.name === 'a' ? '[done] 完成' : '不该执行'
      },
    })
    expect(result.status).toBe('finished')
    expect(result.rounds).toBe(1)
    expect(calls).toBe(1)
  })

  it('maxRounds 被夹在 1..10', async () => {
    const result = await runOrchestration({
      task: 't',
      roles: [{ name: 'a', prompt: 'A' }],
      maxRounds: 99,
      runner: async () => 'x',
    })
    expect(result.rounds).toBe(10)
  })

  it('角色失败按 retryPerRole 重试，耗尽后 failed', async () => {
    const failures: Array<{ role: string; attempt: number; error: string }> = []
    const result = await runOrchestration({
      task: 't',
      roles: [{ name: 'a', prompt: 'A' }],
      maxRounds: 1,
      retryPerRole: 2,
      runner: async () => {
        throw new Error('boom')
      },
      onFailure: (failure) => failures.push(failure),
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBe('boom')
    expect(failures.map((item) => item.attempt)).toEqual([1, 2, 3])
  })

  it('重试后成功则不失败', async () => {
    let attempts = 0
    const result = await runOrchestration({
      task: 't',
      roles: [{ name: 'a', prompt: 'A' }],
      maxRounds: 1,
      retryPerRole: 1,
      runner: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('第一次失败')
        return '重试成功'
      },
    })
    expect(result.status).toBe('finished')
    expect(attempts).toBe(2)
    expect(result.steps[0]?.text).toBe('重试成功')
  })

  it('跳过空名字的 role', async () => {
    const result = await runOrchestration({
      task: 't',
      roles: [
        { name: '  ', prompt: 'x' },
        { name: 'b', prompt: 'B' },
      ],
      maxRounds: 1,
      runner: async ({ role }) => role.name,
    })
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]?.role).toBe('b')
  })
})