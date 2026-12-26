import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 在动态 import 业务模块之前隔离数据目录，避免污染本机真实数据目录。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-preset-gov-test-'))
process.env.WEXORA_SERVER_DATA = tmp
process.env.WEXORA_INSTRUCTION_USER_FILE = path.join(tmp, 'no-user-instructions.md')

import { afterAll, describe, expect, it } from 'vitest'

const { PresetGovernanceService } = await import('../src/services/presetGovernance.js')

afterAll(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    // ignore
  }
})

function makeService(costUsd: number, selectModelSpy?: (model?: string) => void) {
  const service = new PresetGovernanceService({
    presets: {
      read: (id: string) => ({
        id,
        version: 1,
        config: { eval: { suite: 'suite-cost-l12' } },
      }) as never,
      list: () => ({ presets: [] }),
      rollback: () => ({ agentPreset: 'x', version: 1 }),
    },
    runner: (async (input: { model?: string }) => {
      selectModelSpy?.(input.model)
      return { text: '命中期望 42', costUsd, durationMs: 1 }
    }) as never,
  })
  return service
}

describe('L-12 maxAvgCostUsd 按平均成本判定', () => {
  it('20 条用例每条 $0.03、阈值 $0.05 时通过且 avgCostUsd=0.03、totalCostUsd=0.6', async () => {
    const service = makeService(0.03)
    service.saveSuite({
      id: 'suite-cost-l12',
      name: '成本平均阈值',
      model: 'deepseek/deepseek-chat',
      cases: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, prompt: `case ${i}`, expect: '42' })),
      thresholds: { passRate: 1, maxAvgCostUsd: 0.05, maxAvgLatencyMs: 60_000, maxToolDenialRate: 1 },
    })
    const run = await service.runEval('agent')
    expect(run.ok).toBe(true)
    expect(run.avgCostUsd).toBe(0.03)
    expect(run.totalCostUsd).toBe(0.6)
    expect(run.passRate).toBe(1)
  })

  it('阈值收紧到 $0.02 时拦截，reason 明确写「平均成本」', async () => {
    const seenModels: Array<string | undefined> = []
    const service = makeService(0.03, (m) => seenModels.push(m))
    service.saveSuite({
      id: 'suite-cost-l12',
      model: 'deepseek/deepseek-chat',
      cases: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, prompt: `case ${i}`, expect: '42' })),
      thresholds: { passRate: 1, maxAvgCostUsd: 0.02, maxAvgLatencyMs: 60_000, maxToolDenialRate: 1 },
    })
    const run = await service.runEval('agent')
    expect(run.ok).toBe(false)
    expect(run.reason ?? '').toContain('平均成本')
    expect(run.avgCostUsd).toBe(0.03)
    expect(seenModels.every((m) => m === 'deepseek/deepseek-chat')).toBe(true)
  })

  it('可选 maxTotalCostUsd 做 suite 总额封顶并在文案里写「成本总额」', async () => {
    const service = makeService(0.03)
    service.saveSuite({
      id: 'suite-cost-l12',
      cases: Array.from({ length: 20 }, (_, i) => ({ id: `c${i}`, prompt: `case ${i}`, expect: '42' })),
      thresholds: { passRate: 1, maxAvgCostUsd: 1, maxTotalCostUsd: 0.5, maxAvgLatencyMs: 60_000, maxToolDenialRate: 1 },
    })
    const run = await service.runEval('agent')
    expect(run.ok).toBe(false)
    expect(run.reason ?? '').toContain('成本总额')
  })
})
