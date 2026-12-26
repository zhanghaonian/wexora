/**
 * SSRF 守卫验证（C-2）。
 *
 * 用法：`node server/scripts/verify-url-guard.mjs`
 *
 * 断言 `services/urlGuard.ts` 的判定矩阵，以及 `browserFetch` 的**逐跳**校验：
 *   1. 环回 / 私网 / 链路本地（含云元数据 169.254.169.254）字面量全部拒绝；
 *   2. `localhost` / `*.localhost` 拒绝；
 *   3. IPv6 环回 / 唯一本地 / 链路本地拒绝；
 *   4. 公网地址放行；非 http(s) 以 INVALID_ARGUMENTS 拒绝；
 *   5. 十进制 / 十六进制写法（`2130706433`、`0x7f000001`）归一化后仍被拒；
 *   6. `WEXORA_TOOL_ALLOW_PRIVATE_HOSTS=1` 时放行（显式逃生舱）；
 *   7. 重定向到内网时逐跳拦截（否则公网 URL 302 一下就能绕过）。
 *
 * 与 `verify-browser-http.mjs` 的分工：那个脚本打开逃生舱测 `browserFetch`
 * 自身的重定向 / 头检测 / 解压逻辑；这个脚本**不打开**逃生舱，专门测守卫。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

const bundled = esbuild.buildSync({
  stdin: {
    contents:
      "export { ToolError, assertPublicUrl, isPrivateHost, isPrivateIp, isHttpUrl, allowPrivateHosts } from './services/urlGuard.ts';\n" +
      "export { fetchPage, inspectUrl } from './services/browserFetch.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src'),
    loader: 'ts',
    sourcefile: 'verify-url-guard-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'index.js')).href) },
})
const { ToolError, assertPublicUrl, isPrivateHost, isPrivateIp, isHttpUrl, allowPrivateHosts, fetchPage } =
  await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

/** 断言 assertPublicUrl 以给定 code 拒绝。 */
async function rejects(name, url, code) {
  try {
    await assertPublicUrl(new URL(url))
    check(name, false, '未抛异常（放行了）')
  } catch (error) {
    if (!(error instanceof ToolError)) {
      check(name, false, `抛的不是 ToolError：${String(error)}`)
      return
    }
    check(name, error.code === code, `code=${error.code}（期望 ${code}）`)
  }
}

async function allows(name, url) {
  try {
    await assertPublicUrl(new URL(url))
    check(name, true)
  } catch (error) {
    check(name, false, `被拒：${String(error?.message ?? error)}`)
  }
}

// ---- 1/2/3. 字面量判定 ----
console.log('字面量私网判定')
for (const [label, host] of [
  ['环回 IPv4', '127.0.0.1'],
  ['环回 IPv4 变体', '127.1.2.3'],
  ['私网 10/8', '10.0.0.1'],
  ['私网 192.168/16', '192.168.1.1'],
  ['私网 172.16/12', '172.16.0.1'],
  ['私网 172.31/12', '172.31.255.255'],
  ['云元数据 / 链路本地', '169.254.169.254'],
  ['CGNAT 100.64/10', '100.64.0.1'],
  ['全零 0/8', '0.0.0.0'],
  ['IPv6 环回', '::1'],
  ['IPv6 未指定', '::'],
  ['IPv6 唯一本地', 'fc00::1'],
  ['IPv6 链路本地', 'fe80::1'],
]) {
  check(`拒绝 ${label}：${host}`, isPrivateHost(host))
}

check('拒绝 localhost', isPrivateHost('localhost'))
check('拒绝 *.localhost', isPrivateHost('dev.localhost'))
check('IPv4-mapped IPv6 判定为私网', isPrivateIp('::ffff:127.0.0.1'))
check('公网 IP 不是私网', !isPrivateIp('93.184.216.34'))
check('公网主机名不是私网', !isPrivateHost('example.com'))

// ---- 4. 协议与放行 ----
console.log('\n协议与放行')
await rejects('拒绝 file://', 'file:///C:/Windows/win.ini', 'INVALID_ARGUMENTS')
await rejects('拒绝 gopher://', 'gopher://127.0.0.1:70/', 'INVALID_ARGUMENTS')
await allows('放行公网 https', 'https://example.com/')
await allows('放行公网 http', 'http://example.com:8080/x')

// ---- 5. 归一化绕过 ----
console.log('\n归一化写法')
await rejects('拒绝十进制环回 2130706433', 'http://2130706433/', 'NETWORK_BLOCKED')
await rejects('拒绝十六进制环回 0x7f000001', 'http://0x7f000001/', 'NETWORK_BLOCKED')
await rejects('拒绝 [::ffff:127.0.0.1]（靠 DNS 兜底）', 'http://[::ffff:127.0.0.1]/', 'NETWORK_BLOCKED')

// ---- 6. 逃生舱 ----
console.log('\n逃生舱')
const saved = process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = '1'
check('allowPrivateHosts() 读到开关', allowPrivateHosts() === true)
await allows('开关打开时放行 127.0.0.1', 'http://127.0.0.1:8080/')
if (saved === undefined) delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
else process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = saved
check('开关关闭时不再放行', allowPrivateHosts() === false)

// ---- 7. 逐跳重定向 ----
console.log('\n逐跳重定向')
// 守卫挂在「发请求之前」，所以逃生舱关闭时连回环的第一跳都过不去。
const probe = http.createServer((_req, res) => {
  res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
  res.end()
})
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
const probePort = probe.address().port
try {
  const saved = process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
  try {
    delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
    const first = await fetchPage(`http://127.0.0.1:${probePort}/`)
    check(
      '逃生舱关闭时第一跳（回环）被拦',
      first.ok === false && /NETWORK_BLOCKED/.test(String(first.error ?? '')),
      JSON.stringify(first.error ?? first).slice(0, 200),
    )
  } finally {
    if (saved === undefined) delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
    else process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = saved
  }
} finally {
  await new Promise((resolve) => probe.close(resolve))
}

// 「公网 URL 302 到内网」这条路径没法在离线环境里端到端跑：第一跳必须真的是
// 公网地址，而本机 fixture 只能是回环/私网，一旦打开逃生舱，第二跳的守卫也
// 一起被同一个开关放开。所以这里做**源码级**断言：重定向分支里必须真的调用
// 了 assertPublicUrl，且调用点在协议检查之后、跟随之前。
const redirectSource = fs.readFileSync(path.join(SERVER_ROOT, 'src', 'services', 'browserFetch.ts'), 'utf8')
const protocolCheckAt = redirectSource.indexOf('if (!isHttpUrl(next)) {')
const guardCallAt = redirectSource.indexOf('assertPublicUrl(new URL(next))')
check(
  '重定向分支存在逐跳 assertPublicUrl 调用',
  protocolCheckAt >= 0 && guardCallAt > protocolCheckAt && guardCallAt - protocolCheckAt < 400,
  `协议检查@${protocolCheckAt} 守卫调用@${guardCallAt}`,
)

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)