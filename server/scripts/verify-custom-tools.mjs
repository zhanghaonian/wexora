/**
 * T-10 自定义 HTTP 工具安全收口验证。
 *
 * 用法（先 `npm run build:server`）：
 *   node server/scripts/verify-custom-tools.mjs
 *
 * 覆盖：
 *   1. 敏感 header（Authorization）不落盘明文，存为 `$ref:<ref>` 且凭据密文落盘；
 *   2. POST 自定义工具默认 category=write / approval=always，显式 category 可选；
 *   3. read-only 会话经 `customTool.run` RPC 调用返回 TOOL_ACCESS_READ_ONLY；
 *   4. 默认会话未审批时返回 TOOL_APPROVAL_REQUIRED，授权后真正发出请求且请求头解出 secret；
 *   5. 拒绝冒用内置工具名；删除后注销权限并从注册表移除。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-custom-tools-'))
process.env.WEXORA_SERVER_DATA = tmp
// 测试目标为本机临时 HTTP 服务；生产默认（未设此变量）拒绝私网。
process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = '1'

const fromDist = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

let server
try {
  const [{ ToolRegistry }, customToolsMod, tpMod, routerMod, { CredentialsService }, methodsMod] = await Promise.all([
    fromDist('tools/registry.js'),
    fromDist('services/customTools.js'),
    fromDist('services/toolPermissions.js'),
    fromDist('rpc/router.js'),
    fromDist('services/credentials.js'),
    fromDist('methods/tools.js'),
  ])

  let lastReceived = undefined
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      lastReceived = { method: req.method, auth: req.headers.authorization, body }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ received: true, method: req.method }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  const registry = Object.create(ToolRegistry.prototype)
  registry.tools = new Map()

  const credentials = new CredentialsService()
  customToolsMod.setCustomToolCredentials(credentials)
  customToolsMod.setCustomToolRegistrySync((defs, removedNames) => {
    for (const name of removedNames) registry.unregister(name)
    for (const def of defs) registry.register(def)
  })
  methodsMod.registerToolMethods({ tools: registry })

  const created = await routerMod.dispatch('customTool.create', {
    name: 'post_order_custom',
    method: 'POST',
    url: `http://127.0.0.1:${port}/orders`,
    headers: { Authorization: 'Bearer tok-plain-secret-abcdef1234567890' },
    bodyTemplate: '{{args}}',
  })
  check('customTool.create 成功', created.ok === true, JSON.stringify(created))
  const tool = created.value.tool

  const perm = tpMod.TOOL_PERMISSIONS['post_order_custom']
  check('POST 自定义工具默认 category=write 且 approval=always', perm?.category === 'write' && perm?.approval === 'always', JSON.stringify(perm))
  const diskText = fs.readFileSync(path.join(tmp, 'custom-tools.json'), 'utf8')
  check('custom-tools.json 不含明文 token', !diskText.includes('tok-plain-secret-abcdef1234567890'), diskText.slice(0, 200))
  check('落盘 header 为 $ref 引用', typeof tool.headers.Authorization === 'string' && tool.headers.Authorization.startsWith('$ref:'), tool.headers.Authorization)
  const ref = tool.headers.Authorization.slice(5)
  check('凭据密文文件已写入且内存可 resolve 原值', credentials.resolve(ref) === 'Bearer tok-plain-secret-abcdef1234567890')

  // read-only 会话走 customTool.run RPC
  tpMod.setSessionAccessMode('sess-ro', 'read-only')
  const roRes = await routerMod.dispatch('customTool.run', { id: tool.id, args: { a: 1 }, sessionId: 'sess-ro' })
  check('read-only 会话 customTool.run 返回 TOOL_ACCESS_READ_ONLY',
    roRes.ok === true && roRes.value?.isError === true && roRes.value?.error?.code === 'TOOL_ACCESS_READ_ONLY',
    JSON.stringify(roRes))
  check('read-only 拦截未发出网络请求', lastReceived === undefined)

  // 默认会话未审批
  tpMod.setSessionAccessMode('sess-def', 'workspace-write')
  const noApprove = await routerMod.dispatch('customTool.run', { id: tool.id, args: { a: 2 }, sessionId: 'sess-def' })
  check('未审批时返回 TOOL_APPROVAL_REQUIRED',
    noApprove.ok === true && noApprove.value?.error?.code === 'TOOL_APPROVAL_REQUIRED',
    JSON.stringify(noApprove))

  // 授权后执行成功，请求头解出 secret
  tpMod.grantApproval('post_order_custom', 'sess-def')
  const approved = await routerMod.dispatch('customTool.run', { id: tool.id, args: { sku: 'x' }, sessionId: 'sess-def' })
  check('授权后 customTool.run 执行成功',
    approved.ok === true && approved.value?.isError !== true && lastReceived?.method === 'POST',
    JSON.stringify(approved))
  check('运行时请求头携带解密后的 Authorization',
    lastReceived?.auth === 'Bearer tok-plain-secret-abcdef1234567890', String(lastReceived?.auth))

  // GET 默认 network / never
  const getCreated = customToolsMod.createCustomTool({
    name: 'get_ping_custom',
    method: 'GET',
    url: `http://127.0.0.1:${port}/ping`,
  })
  check('GET 自定义工具默认 category=network / approval=never',
    tpMod.TOOL_PERMISSIONS['get_ping_custom']?.category === 'network' && tpMod.TOOL_PERMISSIONS['get_ping_custom']?.approval === 'never')

  // 显式 category 覆盖
  const explicit = customToolsMod.createCustomTool({
    name: 'explicit_read_custom',
    method: 'GET',
    url: `http://127.0.0.1:${port}/ping`,
    category: 'read',
  })
  check('显式 category 入参生效', tpMod.TOOL_PERMISSIONS['explicit_read_custom']?.category === 'read')
  check('显式 category 工具已进注册表', registry.has(explicit.name))

  // 内置名冲突拒绝
  let builtinClash = false
  try {
    customToolsMod.createCustomTool({ name: 'read_file', method: 'POST', url: `http://127.0.0.1:${port}/` })
  } catch {
    builtinClash = true
  }
  check('拒绝冒用内置工具名 read_file', builtinClash)

  // 删除清理
  const removed = await routerMod.dispatch('customTool.remove', { id: tool.id })
  check('customTool.remove 注销权限与注册表条目',
    removed.ok === true && removed.value?.removed === true && tpMod.TOOL_PERMISSIONS['post_order_custom'] === undefined && !registry.has('post_order_custom'))
  void getCreated
} catch (error) {
  check('执行未抛异常', false, error instanceof Error ? error.stack : String(error))
} finally {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve))
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
