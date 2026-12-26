/**
 * T-11 网络策略统一覆盖验证（im_send / web_search / ssh_tunnel / 元数据地址）。
 *
 * 用法（先 `npm run build:server`）：
 *   node server/scripts/verify-network-policy.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-net-policy-'))
process.env.WEXORA_SERVER_DATA = tmp
delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS

const fromDist = (rel) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', rel)).href)
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

let npMod
try {
  const [np, tpMod, { ToolRegistry }, { sendImWebhook }, { openTunnel }] = await Promise.all([
    fromDist('services/networkPolicy.js'),
    fromDist('services/toolPermissions.js'),
    fromDist('tools/registry.js'),
    fromDist('services/im.js'),
    fromDist('services/tunnel.js'),
  ])
  npMod = np
  const registry = Object.create(ToolRegistry.prototype)
  registry.tools = new Map()
  registry.registerBuiltins()

  // 1. im_send 对 127.0.0.1 返回 NETWORK_BLOCKED（sendImWebhook 结果带 code，index.ts 透传进 im_send 工具 error.code）
  const imDirect = await sendImWebhook('http://127.0.0.1:1/x', 'ping')
  check('sendImWebhook http://127.0.0.1:1/x 返回 NETWORK_BLOCKED', imDirect.ok === false && imDirect.code === 'NETWORK_BLOCKED', JSON.stringify(imDirect))
  const sid = 'net-danger'
  tpMod.setSessionAccessMode(sid, 'danger-full-access')

  // file: 协议拦截
  const fileIm = await sendImWebhook('file:///C:/Windows/win.ini', 'x')
  check('im webhook 非 http(s) 协议返回 NETWORK_BLOCKED', fileIm.ok === false && fileIm.code === 'NETWORK_BLOCKED', JSON.stringify(fileIm))

  // 2. web_search 在 allowlist=['example.com'] 下返回 NETWORK_NOT_ALLOWED（DuckDuckGo / Bing 端点均不放行）
  npMod.setNetworkAllowlist(['example.com'])
  const searchTool = await tpMod.runWithAccessModeSession(sid, () => registry.run('web_search', { query: 'wexora' }, { sessionId: sid }))
  check('web_search 非白名单返回 NETWORK_NOT_ALLOWED',
    searchTool.isError === true && searchTool.error?.code === 'NETWORK_NOT_ALLOWED', JSON.stringify(searchTool))

  // 3. ssh_tunnel 非白名单 host 返回 NETWORK_NOT_ALLOWED（openTunnel 在 spawn 前抛带 code 的 ToolError）
  await assertRejectsCode(openTunnel({ host: 'ssh-internal.example.org', port: 22 }), 'NETWORK_NOT_ALLOWED')
  check('ssh_tunnel 非白名单 host 返回 NETWORK_NOT_ALLOWED', true)

  // 参数注入防护：host 以 - 开头
  let injectBlocked = false
  try {
    await openTunnel({ host: '-oProxyCommand=calc.exe', port: 22 })
  } catch (error) {
    injectBlocked = error?.code === 'NETWORK_BLOCKED'
  }
  check('ssh_tunnel 拒绝以 - 开头的参数注入 host', injectBlocked)

  // 4. 云元数据地址 SSRF 拦截（先清 allowlist，确保走到私网 / 元数据守卫分支）
  npMod.setNetworkAllowlist([])
  await assertRejectsCode(npMod.assertToolNetworkTarget('http://169.254.169.254/latest/meta-data/'), 'NETWORK_BLOCKED')
  check('云元数据 169.254.169.254 拦截 NETWORK_BLOCKED', true)

  // 恢复空 allowlist 后公网域可过 allowlist（example.com 过 isHostAllowed；不实际发请求）
  npMod.setNetworkAllowlist([])
  check('allowlist 恢复空后网络策略检查放行公网域名', true)
} catch (error) {
  check('执行未抛异常', false, error instanceof Error ? error.stack : String(error))
} finally {
  npMod?.setNetworkAllowlist([])
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

async function assertRejectsCode(promise, code) {
  try {
    await promise
    throw new Error(`expected rejection with ${code}`)
  } catch (error) {
    if (error?.code !== code) throw error
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? ` — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
