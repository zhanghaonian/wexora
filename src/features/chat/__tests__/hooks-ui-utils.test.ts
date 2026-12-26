import { describe, expect, it } from 'vitest'
import {
  cloneHookRules,
  createEmptyHookRule,
  formatAuditClock,
  normalizeTimeoutInput,
  sampleHookRules,
} from '../../agent/tabs/hooks-ui-utils'
import { zh as agentZh, en as agentEn } from '../../agent/locales'
import { zh as chatZh, en as chatEn } from '../locales'

describe('HooksTab 纯工具与词条一致性', () => {
  it('草稿辅助函数行为正确且克隆互不影响', () => {
    const empty = createEmptyHookRule('PostToolUse')
    expect(empty.event).toBe('PostToolUse')
    expect(empty.timeoutMs).toBe(5000)
    expect(empty.enabled).toBe(true)

    const samples = sampleHookRules()
    expect(samples.length).toBeGreaterThanOrEqual(2)
    expect(samples.some((s) => s.event === 'PostToolUse')).toBe(true)
    expect(samples.some((s) => s.event === 'PreToolUse')).toBe(true)
    for (const s of samples) expect(s.command.length).toBeGreaterThan(0)

    const cloned = cloneHookRules(samples)
    cloned[0]!.command = 'changed'
    expect(samples[0]!.command).not.toBe('changed')

    expect(normalizeTimeoutInput('100')).toBe(500)
    expect(normalizeTimeoutInput('99999')).toBe(30_000)
    expect(normalizeTimeoutInput('abc')).toBe(5000)
    expect(normalizeTimeoutInput('1500.8')).toBe(1500)
    expect(formatAuditClock('not-a-date')).toBe('not-a-date')
    expect(formatAuditClock('2026-12-25T09:30:05.000Z')).toMatch(/\d{2}:\d{2}:\d{2}/)
  })

  it('agent 与 chat 字典 zh/en 键集一致且 hooks 词条齐全', () => {
    const agentKeysZh = Object.keys(agentZh).sort()
    const agentKeysEn = Object.keys(agentEn).sort()
    expect(agentKeysEn).toEqual(agentKeysZh)

    const chatKeysZh = Object.keys(chatZh).sort()
    const chatKeysEn = Object.keys(chatEn).sort()
    expect(chatKeysEn).toEqual(chatKeysZh)

    const hookKeys = Object.keys(agentZh).filter((k) => k === 'tabHooks' || k.startsWith('hooks'))
    expect(hookKeys.length).toBeGreaterThan(40)
    for (const key of hookKeys) {
      expect(String((agentZh as Record<string, string>)[key] ?? '').length).toBeGreaterThan(0)
      expect(String((agentEn as Record<string, string>)[key] ?? '').length).toBeGreaterThan(0)
    }
    for (const key of ['openHooksPage', 'openHooksHint'] as const) {
      expect(String((chatZh as Record<string, string>)[key] ?? '').length).toBeGreaterThan(0)
      expect(String((chatEn as Record<string, string>)[key] ?? '').length).toBeGreaterThan(0)
    }
  })
})
