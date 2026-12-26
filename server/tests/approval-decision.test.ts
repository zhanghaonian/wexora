import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

// 在动态 import 服务模块之前把数据根目录重定向到临时目录，避免触碰真实 settings / audit / plans 文件。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-b2-test-'))
process.env.WEXORA_SERVER_DATA = tmpRoot

const { mergeApprovedArgs, sanitizeModifiedArgs } = await import('../src/services/approvalDecision.js')
const { PlanService } = await import('../src/services/plans.js')
const {
  addSessionPermissionRule,
  clearSessionPermissionRules,
  evaluatePermissionRules,
  setPermissionRule,
  removePermissionRule,
} = await import('../src/services/toolPermissions.js')

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe('approvalDecision 纯函数', () => {
  it('脱敏保护合并：未改动的掩码字段保留真实值，改过的字段用新值，删掉的字段不保留', () => {
    const original = { apiKey: 'sk-real-secret', command: 'npm run dev', extra: 'keep?' }
    const snapshot = { apiKey: '***', command: 'npm run dev', extra: 'keep?' }
    const edited = { apiKey: '***', command: 'npm run test' }
    const merged = mergeApprovedArgs(original, snapshot, edited)
    expect(merged.apiKey).toBe('sk-real-secret')
    expect(merged.command).toBe('npm run test')
    expect('extra' in merged).toBe(false)

    const explicitKey = mergeApprovedArgs(original, snapshot, { apiKey: 'new-key', command: 'npm run dev' })
    expect(explicitKey.apiKey).toBe('new-key')
  })

  it('sanitizeModifiedArgs 拒绝非对象、超大数据，剔除原型链键', () => {
    expect(sanitizeModifiedArgs('not object').ok).toBe(false)
    expect(sanitizeModifiedArgs([]).ok).toBe(false)
    const polluted = JSON.parse('{"__proto__":{"polluted":true},"command":"ok"}')
    const r = sanitizeModifiedArgs(polluted)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(Object.prototype.hasOwnProperty.call(r.args, '__proto__')).toBe(false)
      expect(r.args.command).toBe('ok')
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('会话级权限规则求值', () => {
  it('deny 优先于会话 allow，会话 allow 优先于全局 ask，且不影响其它会话', () => {
    const sidA = `sess-a-${Date.now()}`
    const sidB = `sess-b-${Date.now()}`
    clearSessionPermissionRules()
    const globalAsk = setPermissionRule({ tool: 'run_command', effect: 'ask', field: 'commandName', pattern: 'npm' })

    addSessionPermissionRule(sidA, { tool: 'run_command', effect: 'allow', field: 'commandName', pattern: 'npm' })
    expect(evaluatePermissionRules('run_command', { command: 'npm run build' }, sidA)?.effect).toBe('allow')
    expect(evaluatePermissionRules('run_command', { command: 'npm run build' }, sidB)?.effect).toBe('ask')
    expect(evaluatePermissionRules('run_command', { command: 'npm run build' })?.effect).toBe('ask')

    setPermissionRule({ tool: 'run_command', effect: 'deny', field: 'command', pattern: 'npm publish*' })
    expect(evaluatePermissionRules('run_command', { command: 'npm publish --tag next' }, sidA)?.effect).toBe('deny')

    removePermissionRule(globalAsk.id)
    clearSessionPermissionRules()
  })
})

describe('PlanService 审批回执（改参 + 总是允许）', () => {
  it('session-similar：回执合并真实密钥、跨工具同类规则即时生效、决策详情消费一次后清空', async () => {
    const sessionId = `b2-sess-${Date.now()}`
    const plans = new PlanService()
    const p = plans.requestApproval({
      sessionId,
      toolName: 'run_command',
      reason: '需要执行测试',
      arguments: { command: 'npm run dev', apiKey: 'sk-real-123' },
    })

    const waitPromise = plans.waitForApproval(p.approvalId, 5000)
    const receipt = plans.respond({
      rpcId: p.rpcId,
      result: {
        ok: true,
        value: {
          sessionId,
          approvalId: p.approvalId,
          outcome: 'allowed-once',
          decisionScope: 'session-similar',
          modifiedArgs: { ...(p.arguments ?? {}), command: 'npm run test -- --coverage' },
        },
      },
    })
    expect(receipt.accepted).toBe(true)
    expect(await waitPromise).toBe('allowed-once')

    const decision = plans.consumeApprovalDecision(p.approvalId)
    expect(decision?.outcome).toBe('allowed-once')
    expect(decision?.modifiedArgs?.command).toBe('npm run test -- --coverage')
    // 脱敏快照里的 *** 没有被当成用户新值写回，真实 apiKey 被还原。
    expect(decision?.modifiedArgs?.apiKey).toBe('sk-real-123')
    expect(decision?.appliedRule?.field).toBe('commandName')
    expect(decision?.appliedRule?.pattern).toBe('npm')
    expect(plans.consumeApprovalDecision(p.approvalId)).toBeUndefined()

    expect(evaluatePermissionRules('run_command', { command: 'npm run lint' }, sessionId)?.effect).toBe('allow')
  })

  it('always-similar：调用持久化规则钩子并返回规则摘要', async () => {
    const sessionId = `b2-always-${Date.now()}`
    const plans = new PlanService()
    const persisted: Array<{ pattern: string; field?: string }> = []
    plans.setPersistentAllowHook((suggestion) => {
      persisted.push({ pattern: suggestion.pattern, ...(suggestion.field === undefined ? {} : { field: suggestion.field }) })
    })
    const p = plans.requestApproval({
      sessionId,
      toolName: 'run_command',
      arguments: { command: 'pytest tests/' },
    })
    const waitPromise = plans.waitForApproval(p.approvalId, 5000)
    const receipt = plans.respond({
      rpcId: p.rpcId,
      result: {
        ok: true,
        value: { sessionId, approvalId: p.approvalId, outcome: 'allowed-once', decisionScope: 'always-similar' },
      },
    })
    expect(receipt.accepted).toBe(true)
    expect(await waitPromise).toBe('allowed-once')
    expect(persisted).toEqual([{ pattern: 'pytest', field: 'commandName' }])
    plans.consumeApprovalDecision(p.approvalId)
  })

  it('非法 modifiedArgs 返回 bad-response 且审批保持待处理，可重新提交', async () => {
    const sessionId = `b2-invalid-${Date.now()}`
    const plans = new PlanService()
    const p = plans.requestApproval({ sessionId, toolName: 'write_file', arguments: { path: 'a.txt', content: 'hi' } })
    const bad = plans.respond({
      rpcId: p.rpcId,
      result: { ok: true, value: { sessionId, approvalId: p.approvalId, outcome: 'allowed-once', modifiedArgs: 'not-an-object' } },
    })
    expect(bad.accepted).toBe(false)
    expect(plans.pendingApprovals(sessionId).length).toBe(1)

    const ok = plans.respond({
      rpcId: p.rpcId,
      result: { ok: true, value: { sessionId, approvalId: p.approvalId, outcome: 'rejected' } },
    })
    expect(ok.accepted).toBe(true)
    expect(plans.consumeApprovalDecision(p.approvalId)?.outcome).toBe('rejected')
  })
})
