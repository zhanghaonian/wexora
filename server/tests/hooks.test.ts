import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearHookAudit,
  evaluatePreHookOutput,
  formatPostHookFeedback,
  listHookAudit,
  matchToolName,
  parseHooksDocument,
  runHookCommand,
  saveHooksPayload,
  selectMatchingHooks,
  setHooksGlobalEnabledProvider,
  validateHooksForSave,
  type HookCommandRun,
  type HookRule,
} from '../src/services/hooks.js'
import { registerHooksMethods } from '../src/methods/hooks.js'
import { dispatch } from '../src/rpc/router.js'
import { ToolRegistry, runWithToolRoot } from '../src/tools/registry.js'
import { runWithAccessModeSession, setSessionAccessMode } from '../src/services/toolPermissions.js'

function rule(partial: Partial<HookRule>): HookRule {
  return {
    id: partial.id ?? 'r1',
    event: partial.event ?? 'PreToolUse',
    matcher: partial.matcher ?? '',
    command: partial.command ?? 'echo ok',
    timeoutMs: partial.timeoutMs ?? 10_000,
    enabled: partial.enabled ?? true,
  }
}

function runResult(partial: Partial<HookCommandRun>): HookCommandRun {
  return {
    exitCode: 0,
    durationMs: 10,
    timedOut: false,
    stdout: '',
    stderr: '',
    ...partial,
  }
}

describe('hooks 纯函数：解析、匹配与判定', () => {
  it('解析 { hooks } 与裸数组，跳过坏条目并报告坏 JSON', () => {
    const wrapped = parseHooksDocument(JSON.stringify({ hooks: [rule({ command: 'a' }), { bad: true }] }))
    expect(wrapped.error).toBeUndefined()
    expect(wrapped.hooks).toHaveLength(1)
    const bare = parseHooksDocument(JSON.stringify([rule({ command: 'b' })]))
    expect(bare.hooks.map((h) => h.command)).toEqual(['b'])
    expect(parseHooksDocument('{oops').error).toContain('JSON')
  })

  it('保存校验拒绝空命令 / 非法事件 / 超量，并去重 id', () => {
    expect(() => validateHooksForSave([rule({ command: '   ' })])).toThrow('不能为空')
    expect(() => validateHooksForSave([{ ...rule({}), event: 'Stop' }])).toThrow('事件类型无效')
    expect(() => validateHooksForSave(Array.from({ length: 51 }, (_, i) => rule({ id: `x${i}` })))).toThrow('50')
    const saved = validateHooksForSave([rule({ id: 'dup' }), rule({ id: 'dup' })])
    expect(new Set(saved.map((s) => s.id)).size).toBe(2)
  })

  it('matcher 支持空、裸正则、/pat/i 与非法正则子串回退', () => {
    expect(matchToolName('', 'read_file')).toBe(true)
    expect(matchToolName('write_file|edit_file', 'edit_file')).toBe(true)
    expect(matchToolName('write_file|edit_file', 'read_file')).toBe(false)
    expect(matchToolName('/^RUN_/i', 'run_command')).toBe(true)
    expect(matchToolName('write[', 'xxWRITE[yy')).toBe(true)
  })

  it('selectMatchingHooks 项目优先、去重、过滤停用与事件并封顶 5 条', () => {
    const project = [
      rule({ id: 'p0', command: 'same' }),
      rule({ id: 'p1', command: 'p1' }),
      rule({ id: 'p2', command: 'off', enabled: false }),
    ]
    const user = [
      rule({ id: 'u0', command: 'same' }),
      ...Array.from({ length: 8 }, (_, i) => rule({ id: `u${i + 1}`, command: `u${i + 1}` })),
    ]
    const selected = selectMatchingHooks(project, user, 'PreToolUse', 'write_file')
    expect(selected).toHaveLength(5)
    expect(selected.map((s) => s.id)).toEqual(['p0', 'p1', 'u1', 'u2', 'u3'])
    expect(selectMatchingHooks(project, user, 'PostToolUse', 'write_file')).toHaveLength(0)
  })

  it('Pre 判定只有退出码 2 或 JSON block/deny 拦截，超时与非零其它码 fail-open', () => {
    expect(evaluatePreHookOutput(runResult({ exitCode: 2, stderr: '禁止改这个文件' })).block).toBe(true)
    expect(evaluatePreHookOutput(runResult({ exitCode: 2, stderr: '禁止改这个文件' })).reason).toBe('禁止改这个文件')
    expect(evaluatePreHookOutput(runResult({ exitCode: 0, stdout: '{"decision":"block","reason":"JSON 拦截"}' })).reason).toBe('JSON 拦截')
    expect(
      evaluatePreHookOutput(runResult({ exitCode: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"策略拒绝"}}' })).block,
    ).toBe(true)
    expect(evaluatePreHookOutput(runResult({ exitCode: 1, stderr: '普通报错' })).block).toBe(false)
    expect(evaluatePreHookOutput(runResult({ exitCode: null, timedOut: true, stdout: '{"block":true}' })).block).toBe(false)
  })

  it('Post 反馈静默 exit 0 不追加，有输出时汇总且总长封顶 2000', () => {
    expect(formatPostHookFeedback([{ rule: rule({}), run: runResult({}) }])).toBe('')
    const feedback = formatPostHookFeedback([
      { rule: rule({ command: 'prettier' }), run: runResult({ stdout: 'formatted ok' }) },
    ])
    expect(feedback).toContain('PostToolUse 钩子反馈')
    expect(feedback).toContain('formatted ok')
    const big = formatPostHookFeedback(
      Array.from({ length: 5 }, (_, i) => ({
        rule: rule({ command: `cmd-${i}` }),
        run: runResult({ stdout: 'x'.repeat(900) }),
      })),
    )
    expect(big.length).toBeLessThanOrEqual(2000)
    expect(big).toContain('已截断')
  })

  it('子进程 runner 读取 stdin JSON 并在钩子不读 stdin 时不抛 EPIPE', async () => {
    const script = path.join(os.tmpdir(), `wexora-hook-stdin-${process.pid}-${Date.now()}.cjs`)
    fs.writeFileSync(script, "process.stdin.resume();let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{process.stdout.write(s)})")
    try {
      const run = await runHookCommand(
        { command: `"${process.execPath}" "${script}"`, timeoutMs: 5000 },
        { event: 'PreToolUse', toolName: 'write_file', args: { path: 'a.ts' }, cwd: os.tmpdir() },
      )
      expect(run.exitCode).toBe(0)
      expect(JSON.parse(run.stdout).toolName).toBe('write_file')

      const ignoreScript = `${script}.ignore.cjs`
      fs.writeFileSync(ignoreScript, 'process.exit(0)')
      const ignored = await runHookCommand(
        { command: `"${process.execPath}" "${ignoreScript}"`, timeoutMs: 5000 },
        { event: 'PreToolUse', toolName: 'write_file', args: { path: 'a.ts' }, cwd: os.tmpdir() },
      )
      expect(ignored.exitCode).toBe(0)
      fs.rmSync(ignoreScript, { force: true })
    } finally {
      fs.rmSync(script, { force: true })
    }
  })
})

describe('hooks 集成：真实 ToolRegistry 执行链与 RPC', () => {
  let tmpDir = ''
  let globalEnabled = true
  let seq = 0
  let registry: ToolRegistry

  const scriptCmd = (name: string, body: string): string => {
    const file = path.join(tmpDir, `${name}.cjs`)
    fs.writeFileSync(file, body, 'utf8')
    return `"${process.execPath}" "${file}"`
  }

  const runReadFile = (sessionId: string) =>
    runWithAccessModeSession(sessionId, () =>
      runWithToolRoot(tmpDir, () => registry.run('read_file', { path: 'hello.txt' }, { sessionId })),
    )

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-hooks-it-'))
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, 'hello.txt'), 'world content', 'utf8')
    process.env.WEXORA_USER_HOOKS_FILE = path.join(tmpDir, 'user-hooks.json')
    globalEnabled = true
    setHooksGlobalEnabledProvider(() => globalEnabled)
    clearHookAudit()
    registry = new ToolRegistry({} as never, {} as never, {} as never, {} as never, { root: tmpDir })
  })

  afterEach(() => {
    globalEnabled = false
    setHooksGlobalEnabledProvider(undefined)
    delete process.env.WEXORA_USER_HOOKS_FILE
    clearHookAudit()
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // Windows 上子进程句柄释放有延迟，清理失败不应把测试判红。
    }
  })

  it('默认全局关闭时钩子不执行；开启后 Pre 退出码 2 拦截工具并返回 HOOK_BLOCKED', async () => {
    globalEnabled = false
    const cmd = scriptCmd('block-off', 'process.stderr.write("禁止修改核心文件");process.exit(2)')
    const saved = saveHooksPayloadLocal([rule({ id: 'guard', command: cmd, matcher: 'read_file' })])
    expect(fs.existsSync(saved.file)).toBe(true)

    const offResult = await runReadFile(`hooks-s-${++seq}`)
    expect(offResult.isError).not.toBe(true)

    globalEnabled = true
    const onResult = await runReadFile(`hooks-s-${++seq}`)
    expect(onResult.isError).toBe(true)
    expect(onResult.error?.code).toBe('HOOK_BLOCKED')
    expect(onResult.content).toContain('禁止修改核心文件')
    expect(listHookAudit()[0]?.outcome).toBe('block')
  }, 15_000)

  function saveHooksPayloadLocal(hooks: HookRule[]): { saved: true; file: string; hooks: HookRule[] } {
    return saveHooksPayload({ scope: 'project', cwd: tmpDir, hooks })
  }

  it('Pre JSON block 拦截，普通非零退出码（exit 1）与超时均 fail-open', async () => {
    globalEnabled = true
    const jsonBlock = scriptCmd('json-block', "process.stdout.write(JSON.stringify({decision:'block',reason:'JSON 策略拦截'}))")
    saveHooksPayloadLocal([rule({ id: 'jb', command: jsonBlock })])
    const blocked = await runReadFile(`hooks-s-${++seq}`)
    expect(blocked.isError).toBe(true)
    expect(blocked.content).toContain('JSON 策略拦截')

    const exitOne = scriptCmd('exit-one', 'process.stderr.write("lint warn only");process.exit(1)')
    saveHooksPayloadLocal([rule({ id: 'e1', command: exitOne })])
    const failOpen1 = await runReadFile(`hooks-s-${++seq}`)
    expect(failOpen1.isError).not.toBe(true)
    expect(failOpen1.content).toContain('world content')

    const sleeper = scriptCmd('sleeper', 'setTimeout(() => {}, 5000)')
    saveHooksPayloadLocal([rule({ id: 'slow', command: sleeper, timeoutMs: 500 })])
    const failOpenTimeout = await runReadFile(`hooks-s-${++seq}`)
    expect(failOpenTimeout.isError).not.toBe(true)
    expect(failOpenTimeout.content).toContain('world content')
    expect(listHookAudit().some((a) => a.outcome === 'timeout' && a.hookId === 'slow')).toBe(true)
  }, 20_000)

  it('PostToolUse 静默 exit 0 不改动结果；有 stdout 时追加反馈且不改 isError', async () => {
    globalEnabled = true
    const plain = await runReadFile(`hooks-s-${++seq}`)
    expect(plain.content).toBeDefined()

    const silent = scriptCmd('silent', 'process.exit(0)')
    saveHooksPayloadLocal([rule({ id: 'ps', event: 'PostToolUse', command: silent })])
    const silentResult = await runReadFile(`hooks-s-${++seq}`)
    expect(silentResult.content).toBe(plain.content)

    const noisy = scriptCmd('noisy', "process.stdout.write('lint: checked ok')")
    saveHooksPayloadLocal([rule({ id: 'pn', event: 'PostToolUse', command: noisy })])
    const noisyResult = await runReadFile(`hooks-s-${++seq}`)
    expect(noisyResult.isError).not.toBe(true)
    expect(noisyResult.content).toContain('world content')
    expect(noisyResult.content).toContain('PostToolUse 钩子反馈')
    expect(noisyResult.content).toContain('lint: checked ok')
  }, 20_000)

  it('read-only 会话跳过外部 shell 钩子并记录 skip 审计', async () => {
    globalEnabled = true
    const blockCmd = scriptCmd('ro-block', 'process.stderr.write("SHOULD NOT RUN");process.exit(2)')
    const noisyCmd = scriptCmd('ro-noisy', "process.stdout.write('POST SHOULD NOT RUN')")
    saveHooksPayloadLocal([
      rule({ id: 'rb', event: 'PreToolUse', command: blockCmd }),
      rule({ id: 'rn', event: 'PostToolUse', command: noisyCmd }),
    ])
    const sid = `hooks-ro-${++seq}`
    setSessionAccessMode(sid, 'read-only')
    try {
      const result = await runReadFile(sid)
      expect(result.isError).not.toBe(true)
      expect(result.content).toContain('world content')
      expect(result.content).not.toContain('POST SHOULD NOT RUN')
      const audit = listHookAudit()
      expect(audit.length).toBeGreaterThan(0)
      expect(audit.every((a) => a.outcome === 'skip')).toBe(true)
    } finally {
      setSessionAccessMode(sid, 'workspace-write')
    }
  }, 15_000)

  it('RPC hooks.get / hooks.save / hooks.test 走通路由并校验错误', async () => {
    registerHooksMethods({
      sessions: { cwdOf: () => tmpDir },
      settings: { value: <T,>(ns: string): T => (ns === 'wexora-hooks' ? ({ enabled: true } as unknown as T) : ({} as T)) },
    })
    const blockCmd = scriptCmd('rpc-test', 'process.stdin.resume();process.stderr.write("RPC 拦截测试");process.exit(2)')
    const saveRes = await dispatch('hooks.save', { scope: 'project', cwd: tmpDir, hooks: [rule({ id: 'rpc1', command: blockCmd })] })
    expect(saveRes.ok).toBe(true)

    const getRes = await dispatch('hooks.get', { cwd: tmpDir })
    expect(getRes.ok).toBe(true)
    const snap = (getRes as unknown as { value: { globalEnabled: boolean; projectHooks: HookRule[] } }).value
    expect(snap.globalEnabled).toBe(true)
    expect(snap.projectHooks).toHaveLength(1)
    expect(snap.projectHooks[0]?.id).toBe('rpc1')

    const testRes = await dispatch('hooks.test', { command: blockCmd, cwd: tmpDir })
    expect(testRes.ok).toBe(true)
    const tv = (testRes as unknown as { value: { block: boolean; exitCode: number; reason?: string } }).value
    expect(tv.exitCode).toBe(2)
    expect(tv.block).toBe(true)
    expect(tv.reason).toContain('RPC 拦截测试')

    const badRes = await dispatch('hooks.save', { scope: 'project', cwd: tmpDir, hooks: [rule({ command: ' ' })] })
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) expect(badRes.error.code).toBe('bad-request')
  }, 15_000)
})
