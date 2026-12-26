import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// 必须在 customTools.ts 首次动态 import 前设好数据目录与私网放行（仅测试本机回环服务）。
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-ct-template-'))
process.env.WEXORA_SERVER_DATA = tmpData
process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = '1'

let baseUrl = ''
let server: http.Server
let lastReceived: { method: string; url: string; body: string } | null = null

type CustomToolsMod = typeof import('../src/services/customTools.js')
let ct: CustomToolsMod
let dispatch: typeof import('../src/rpc/router.js').dispatch
let tp: typeof import('../src/services/toolPermissions.js')
let registry: import('../src/tools/registry.js').ToolRegistry

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      lastReceived = { method: req.method ?? '', url: req.url ?? '', body }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ echoed: true }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}`

  const routerMod = await import('../src/rpc/router.js')
  const registryMod = await import('../src/tools/registry.js')
  tp = await import('../src/services/toolPermissions.js')
  ct = await import('../src/services/customTools.js')
  const { CredentialsService } = await import('../src/services/credentials.js')
  const methodsMod = await import('../src/methods/tools.js')

  ct.setCustomToolCredentials(new CredentialsService())
  registry = new registryMod.ToolRegistry(null as never, null as never, null as never, null as never, { root: tmpData })
  ct.setCustomToolRegistrySync((defs, removedNames) => {
    for (const n of removedNames) registry.unregister(n)
    for (const d of defs) registry.register(d)
  })
  methodsMod.registerToolMethods({ tools: registry } as never)
  dispatch = routerMod.dispatch
})

afterAll(async () => {
  ct?.setCustomToolRegistrySync(undefined)
  ct?.setCustomToolCredentials(undefined)
  if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()))
  delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
  fs.rmSync(tmpData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('自定义 HTTP 工具：URL 插值与请求体防二次编码 + 门禁闭环', () => {
  it('纯函数：URL 参数编码、body JSON 原样保留与非 JSON 原样发送', () => {
    expect(ct.interpolateToolUrl('https://example.com/search?q={{args.q}}&fixed=1', { q: 'a&b c' })).toBe(
      'https://example.com/search?q=a%26b%20c&fixed=1',
    )
    const body = ct.serializeToolBody('{"sku":"x","qty":2}')
    expect(JSON.parse(body)).toEqual({ sku: 'x', qty: 2 })
    expect(ct.serializeToolBody('k=v&b=2')).toBe('k=v&b=2')
  })

  it('真实 HTTP 往返：GET URL 参数插值与 POST JSON 模板不二次编码，且审批/删除闭环生效', async () => {
    const getRes = await dispatch('customTool.create', {
      name: 'ct_search_tpl',
      method: 'GET',
      url: `${baseUrl}/search?q={{args.q}}`,
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    })
    expect(getRes.ok).toBe(true)

    const postRes = await dispatch('customTool.create', {
      name: 'ct_order_tpl',
      method: 'POST',
      url: `${baseUrl}/orders`,
      bodyTemplate: '{"sku":"{{args.sku}}","qty":{{args.qty}}}',
      inputSchema: {
        type: 'object',
        properties: { sku: { type: 'string' }, qty: { type: 'number' } },
        required: ['sku', 'qty'],
      },
    })
    expect(postRes.ok).toBe(true)
    const postTool = (postRes as unknown as { value: { tool: { id: string } } }).value.tool

    // 列表 RPC 能看到刚创建的工具
    const listRes = await dispatch('customTool.list', {})
    const listed = (listRes as unknown as { value: { tools: Array<{ name: string }> } }).value.tools
    expect(listed.map((t) => t.name)).toEqual(expect.arrayContaining(['ct_search_tpl', 'ct_order_tpl']))

    // 未审批时 POST 工具被门禁拦下，不发网络请求
    lastReceived = null
    const unapproved = await dispatch('customTool.run', {
      id: postTool.id,
      args: { sku: 'sku-1', qty: 3 },
      sessionId: 'ct-gate-session',
    })
    const unappVal = (unapproved as unknown as { value: { error?: { code?: string } } }).value
    expect(unappVal.error?.code).toBe('TOOL_APPROVAL_REQUIRED')
    expect(lastReceived).toBeNull()

    // 授权后真正发出请求：body 必须是 JSON 对象而非二次编码字符串
    tp.grantApproval('ct_order_tpl', 'ct-gate-session')
    const approved = await dispatch('customTool.run', {
      id: postTool.id,
      args: { sku: 'sku-1', qty: 3 },
      sessionId: 'ct-gate-session',
    })
    expect(approved.ok).toBe(true)
    expect(lastReceived).not.toBeNull()
    expect(JSON.parse(lastReceived!.body)).toEqual({ sku: 'sku-1', qty: 3 })

    // 默认 {{args}} 模板同样是 JSON 对象正文
    const defaultBodyTool = ct.createCustomTool({
      name: 'ct_default_body',
      method: 'POST',
      url: `${baseUrl}/default`,
      category: 'read',
    })
    const defaultRun = await ct.runCustomTool(defaultBodyTool.id, { a: 1 })
    expect(defaultRun.isError).not.toBe(true)
    expect(JSON.parse(lastReceived!.body)).toEqual({ a: 1 })

    // GET URL 参数插值经 tools.run 真实请求生效（network/never 不需审批）
    const getRun = await dispatch('customTool.run', { id: 'ct_search_tpl', args: { q: 'red & blue' } })
    expect(getRun.ok).toBe(true)
    expect(lastReceived!.method).toBe('GET')
    expect(lastReceived!.url).toBe('/search?q=red%20%26%20blue')
    expect(lastReceived!.body).toBe('')

    // UI 删除走 customTool.remove：注销注册表条目
    const rem = await dispatch('customTool.remove', { id: postTool.id })
    expect(rem.ok).toBe(true)
    expect(registry.has('ct_order_tpl')).toBe(false)
  }, 20_000)
})
