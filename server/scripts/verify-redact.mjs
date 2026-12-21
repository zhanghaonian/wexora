/**
 * 敏感信息脱敏验证（P0-14）。
 *
 * 用法：node server/scripts/verify-redact.mjs
 *
 * 用 esbuild 在内存里打包 `server/src/utils/redact.ts`，不依赖 dist。
 */
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild。请先 npm install。')
  process.exit(2)
}

const result = esbuild.buildSync({
  stdin: {
    contents: "export * from './utils/redact.ts'",
    resolveDir: path.join(SERVER_ROOT, 'src'),
    loader: 'ts',
    sourcefile: 'verify-redact-entry.ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  external: ['node:*'],
  target: 'node20',
  logLevel: 'silent',
})
const { redactSecrets, redactValue } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const openai = 'sk-' + 'a'.repeat(32)
check('OpenAI sk-* 被脱敏', !redactSecrets(`key=${openai}`).includes(openai) && redactSecrets(`key=${openai}`).includes('[REDACTED]'))
const anthropic = 'sk-ant-' + 'b'.repeat(32)
check('Anthropic sk-ant-* 被脱敏', !redactSecrets(anthropic).includes(anthropic))
check('Bearer token 被脱敏', redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz').includes('Bearer [REDACTED]'))
check('GitHub token 被脱敏', redactSecrets('ghp_' + 'c'.repeat(36)).includes('[REDACTED]'))
check('AWS key 被脱敏', redactSecrets('AKIA' + 'D'.repeat(16)).includes('[REDACTED]'))
check('JWT 被脱敏', redactSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij').includes('[REDACTED]'))
check(
  'PEM 私钥被脱敏',
  redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----').includes('[REDACTED]'),
)
check('password 赋值被脱敏', redactSecrets('password=hunter2hunter2').includes('[REDACTED]'))
check('普通文本不被误伤', redactSecrets('const token = getUserToken()') === 'const token = getUserToken()')

const value = redactValue({
  password: 'hunter2hunter2',
  nested: { apiKey: openai, list: ['ghp_' + 'd'.repeat(36), 'safe'] },
})
check(
  'redactValue 深脱敏对象',
  value.password === '[REDACTED]' &&
    value.nested.apiKey === '[REDACTED]' &&
    value.nested.list[0] === '[REDACTED]' &&
    value.nested.list[1] === 'safe',
)

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.ok ? '' : ` — ${item.detail}`}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
if (failed > 0) process.exit(1)
