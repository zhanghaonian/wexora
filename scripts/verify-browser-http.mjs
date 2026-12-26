/**
 * 内置浏览器 HTTP 支持验证（不启动 Electron）。
 *
 * 覆盖两件事：
 *   1. 地址栏归一化：显式 http 不被升级、裸域名补 https、本机地址补 http、
 *      危险协议被拒绝；
 *   2. 服务端 `browser.inspect` / `browser.fetch`：跟随重定向、识别
 *      X-Frame-Options / CSP frame-ancestors、解压 gzip、拒绝非 http(s)。
 *
 * 运行：`node scripts/verify-browser-http.mjs`
 *
 * 说明（C-2 之后）：
 *   - 用 esbuild 在内存里打包 `.ts` 源码再 import，和 `verify-tool-sandbox.mjs`
 *     同一套做法。直接 `import '../x.ts'` 在 Node 原生 type-stripping 下走不通：
 *     `browserFetch.ts` 现在有相对导入（`./urlGuard.js`），strip-types 不会把
 *     `.js` 重写成 `.ts`。
 *   - fixture 服务器在 `127.0.0.1`，而 SSRF 守卫按设计拦内网。这里显式打开
 *     `WEXORA_TOOL_ALLOW_PRIVATE_HOSTS`：本脚本测的是 `browserFetch` 自身的
 *     重定向 / 头检测 / 解压逻辑，不是守卫（守卫另有 `verify-url-guard.mjs`）。
 */
import http from 'node:http'
import zlib from 'node:zlib'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 必须在 import 被测模块之前设好：fixture 是回环地址。
process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = '1'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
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
      "export { normalizeUrl } from './src/features/preview/browser-url.ts';\n" +
      "export { normalizeBrowserUrl } from './server/src/services/browser.ts';\n" +
      "export { fetchPage, inspectUrl } from './server/src/services/browserFetch.ts';\n",
    resolveDir: REPO_ROOT,
    loader: 'ts',
    sourcefile: 'verify-browser-http-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'server', 'dist', 'index.js')).href) },
})
const { normalizeUrl, normalizeBrowserUrl, fetchPage, inspectUrl } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)

const PAGE = '<!doctype html><html><head><title>t</title></head><body>WEXORA-HTTP-OK</body></html>'
const FINAL = '<!doctype html><html><body>WEXORA-FINAL</body></html>'
const GZIP = '<!doctype html><html><body>WEXORA-GZIP</body></html>'

const server = http.createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0]
  if (path === '/redirect') {
    res.writeHead(302, { location: '/final' })
    res.end()
    return
  }
  if (path === '/final') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(FINAL)
    return
  }
  if (path === '/frame-deny') {
    res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' })
    res.end(PAGE)
    return
  }
  if (path === '/frame-sameorigin') {
    res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'SAMEORIGIN' })
    res.end(PAGE)
    return
  }
  if (path === '/csp-none') {
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    })
    res.end(PAGE)
    return
  }
  if (path === '/csp-star') {
    res.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy': "default-src 'self'; frame-ancestors *",
    })
    res.end(PAGE)
    return
  }
  if (path === '/gzip') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-encoding': 'gzip',
    })
    res.end(zlib.gzipSync(Buffer.from(GZIP, 'utf8')))
    return
  }
  if (path === '/binary') {
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    return
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
const port = typeof address === 'object' && address !== null ? address.port : 0
const base = `http://127.0.0.1:${port}`

let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    console.log(`  PASS  ${name}`)
  } else {
    failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

function eq(name, actual, expected) {
  check(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

console.log('地址栏归一化')
eq('显式 http 保持 http', normalizeUrl('http://example.com'), 'http://example.com')
eq('显式 http 带路径保持 http', normalizeUrl('http://127.0.0.1:8899/a?b=1'), 'http://127.0.0.1:8899/a?b=1')
eq('大写 HTTP 只小写 scheme', normalizeUrl('HTTP://Example.com/A'), 'http://Example.com/A')
eq('显式 https 保持 https', normalizeUrl('https://example.com'), 'https://example.com')
eq('裸域名补 https', normalizeUrl('example.com'), 'https://example.com')
eq('裸域名带端口补 https', normalizeUrl('example.com:8080/x'), 'https://example.com:8080/x')
eq('localhost 补 http', normalizeUrl('localhost:8899'), 'http://localhost:8899')
eq('127.0.0.1 补 http', normalizeUrl('127.0.0.1:8899/'), 'http://127.0.0.1:8899/')
eq('192.168 补 http', normalizeUrl('192.168.1.20:8080'), 'http://192.168.1.20:8080')
eq('10.x 补 http', normalizeUrl('10.0.0.5'), 'http://10.0.0.5')
eq('单段主机名补 http', normalizeUrl('devbox:3000'), 'http://devbox:3000')
eq('about:blank 保留', normalizeUrl('about:blank'), 'about:blank')
eq('file:// 保留', normalizeUrl('file:///C:/tmp/a.html'), 'file:///C:/tmp/a.html')
eq('协议相对地址补 https', normalizeUrl('//example.com/x'), 'https://example.com/x')
eq('javascript: 被拒绝', normalizeUrl('javascript:alert(1)'), '')
eq('data: 被拒绝', normalizeUrl('data:text/html,x'), '')
eq('mailto: 被拒绝', normalizeUrl('mailto:a@b.com'), '')

console.log('服务端 URL 归一化')
eq('服务端：显式 http 保持', normalizeBrowserUrl('http://example.com'), 'http://example.com')
eq('服务端：localhost 补 http', normalizeBrowserUrl('localhost:8899'), 'http://localhost:8899')
eq('服务端：裸域名补 https', normalizeBrowserUrl('example.com'), 'https://example.com')
eq('服务端：javascript: 被拒绝', normalizeBrowserUrl('javascript:alert(1)'), '')
eq('服务端：协议相对地址补 https', normalizeBrowserUrl('//example.com/x'), 'https://example.com/x')

console.log('服务端探测 / 取页')
const direct = await inspectUrl(`${base}/`)
check('http 页面可探测', direct.ok && direct.status === 200 && direct.finalUrl === `${base}/`, JSON.stringify(direct))
check('http 页面不判为禁止内嵌', direct.frameBlocked === false, JSON.stringify(direct))

const redirected = await inspectUrl(`${base}/redirect`)
check('跟随重定向到最终地址', redirected.ok && redirected.finalUrl === `${base}/final`, JSON.stringify(redirected))

const deny = await inspectUrl(`${base}/frame-deny`)
check('识别 X-Frame-Options: DENY', deny.frameBlocked && /X-Frame-Options/i.test(deny.frameBlockReason ?? ''), JSON.stringify(deny))

const sameOrigin = await inspectUrl(`${base}/frame-sameorigin`)
check('识别 X-Frame-Options: SAMEORIGIN', sameOrigin.frameBlocked, JSON.stringify(sameOrigin))

const cspNone = await inspectUrl(`${base}/csp-none`)
check('识别 CSP frame-ancestors none', cspNone.frameBlocked && /frame-ancestors/i.test(cspNone.frameBlockReason ?? ''), JSON.stringify(cspNone))

const cspStar = await inspectUrl(`${base}/csp-star`)
check('frame-ancestors * 不判为禁止', cspStar.frameBlocked === false, JSON.stringify(cspStar))

const gzipped = await fetchPage(`${base}/gzip`)
check('gzip 响应可解压', gzipped.ok && gzipped.html.includes('WEXORA-GZIP'), JSON.stringify({ ...gzipped, html: gzipped.html.slice(0, 40) }))

const binary = await fetchPage(`${base}/binary`)
check('非文本内容返回空 html', binary.html === '' && binary.contentType.includes('image/png'), JSON.stringify({ ...binary, html: '' }))

const followed = await fetchPage(`${base}/redirect`)
check('取页跟随重定向', followed.ok && followed.finalUrl === `${base}/final` && followed.html.includes('WEXORA-FINAL'), JSON.stringify({ ...followed, html: followed.html.slice(0, 40) }))

const fileUrl = await inspectUrl('file:///C:/Windows/win.ini')
check('拒绝 file://', fileUrl.ok === false && /只支持/.test(fileUrl.error ?? ''), JSON.stringify(fileUrl))

const refused = await inspectUrl('http://127.0.0.1:1/')
check('连接失败返回结构化错误', refused.ok === false && (refused.error ?? '').length > 0, JSON.stringify(refused))

server.close()

console.log('')
if (failures.length > 0) {
  console.error(`失败 ${failures.length} 项：`)
  for (const item of failures) console.error(`  - ${item}`)
  process.exit(1)
}
console.log(`全部通过（${passed} 项）`)
