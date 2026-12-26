import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { listRoutes, route } from '../src/rpc/router.js'

// check-rpc-contract.mjs 是纯 ESM 脚本（导出 evaluateRpcContract），通过动态路径导入。
// @ts-expect-error 无 .d.ts 的 mjs 模块
const { evaluateRpcContract } = (await import(path.resolve(process.cwd(), 'scripts/check-rpc-contract.mjs'))) as {
  evaluateRpcContract: (input: {
    contractNames: string[]
    backendRoutes: string[]
    httpEndpoints?: string[]
    literalNames?: string[]
  }) => { missingInBackend: string[]; missingInContract: string[]; unknownLiterals: string[] }
}

describe('E-3 RPC 契约门禁', () => {
  it('router.ts listRoutes() 返回运行期注册表，重复注册触发 console.warn 且不崩', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      route('zz-contract-test.one', async () => 1)
      expect(listRoutes()).toContain('zz-contract-test.one')
      route('zz-contract-test.one', async () => 2)
      expect(warnSpy).toHaveBeenCalled()
      const msg = String(warnSpy.mock.calls.at(-1)?.[0] ?? '')
      expect(msg).toContain('zz-contract-test.one')
      expect(msg).toContain('overridden at')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('evaluateRpcContract 双向与字面量核对', () => {
    const ok = evaluateRpcContract({
      contractNames: ['task.list'],
      backendRoutes: ['task.list', 'session.get'],
      literalNames: ['session.get'],
    })
    expect(ok.missingInBackend).toEqual([])
    expect(ok.missingInContract).toEqual([])
    expect(ok.unknownLiterals).toEqual([])

    const bad = evaluateRpcContract({
      contractNames: ['task.starts'],
      backendRoutes: ['task.list'],
      httpEndpoints: ['events.mux'],
      literalNames: ['typo.wrong', 'events.mux'],
    })
    expect(bad.missingInBackend).toEqual(['task.starts'])
    expect(bad.missingInContract).toEqual(['task.list'])
    expect(bad.unknownLiterals).toEqual(['typo.wrong'])
  })

  it('前端 AGENT_API_NAMESPACES 的 wire 值均为 domain.method 形态且无重复', () => {
    const text = fs.readFileSync(path.join(process.cwd(), 'src/features/agent/api-namespaces.ts'), 'utf8')
    const matches = [...text.matchAll(/:\s*'([a-z][a-zA-Z0-9]*\.[a-zA-Z0-9_.]+)'/g)].map((m) => m[1]!)
    expect(matches.length).toBeGreaterThan(60)
    expect(new Set(matches).size).toBe(matches.length)
  })
})
