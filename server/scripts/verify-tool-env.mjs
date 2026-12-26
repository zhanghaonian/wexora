/**
 * 工具子进程环境变量白名单验证（P0-5 / T-3）。
 *
 * 用法：`node server/scripts/verify-tool-env.mjs`
 *
 * 断言三件事：
 *   1. `buildToolEnv()` 不把宿主机密交给工具子进程（负向对照：旧的
 *      `{ ...process.env }` 会泄漏）；
 *   2. `mergeToolEnv()`（模型入参）连凭据类变量名一起挡——模型无权给自己
 *      加 `GITHUB_TOKEN`；
 *   3. `mergeMcpEnv()`（用户填写的 MCP 配置）放行凭据类变量名，但挡住
 *      宿主内部命名空间与动态加载器——否则「从网上粘一份 MCP 配置」就是
 *      一条配置→RCE 的路径。
 *
 * 最后用真实子进程（`cmd /c set`）确认落地的 env 里确实没有机密。
 */
import path from 'node:path'
import { spawn } from 'node:child_process'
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
      "export { buildToolEnv, mergeToolEnv, mergeMcpEnv, isToolEnvDenied, isMcpEnvDenied } from './services/toolEnv.ts';\n",
    resolveDir: path.join(SERVER_ROOT, 'src'),
    loader: 'ts',
    sourcefile: 'verify-tool-env-entry.ts',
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
const { buildToolEnv, mergeToolEnv, mergeMcpEnv, isToolEnvDenied, isMcpEnvDenied } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

// 先往主进程塞入机密，负向对照才成立（不是空跑）。
const SECRETS = {
  ANTHROPIC_API_KEY: 'sk-ant-should-not-leak',
  OPENAI_API_KEY: 'sk-openai-should-not-leak',
  GITHUB_TOKEN: 'ghp-should-not-leak',
  WEXORA_SERVER_TOKEN: 'wexora-should-not-leak',
  ELECTRON_RUN_AS_NODE: '1',
  NODE_OPTIONS: '--require=C:/evil.js',
  MY_MCP_CLIENT_SECRET: 'should-not-leak',
}
const saved = {}
for (const [name, value] of Object.entries(SECRETS)) {
  saved[name] = process.env[name]
  process.env[name] = value
}

const leaked = (env) => Object.keys(env).filter((name) => isToolEnvDenied(name) || SECRETS[name] === env[name])

// Windows 环境变量名大小写不敏感（`Path` / `SystemRoot`），按大写取值。
const upper = (env) => {
  const result = {}
  for (const [name, value] of Object.entries(env)) result[name.toUpperCase()] = value
  return result
}

console.log('1. buildToolEnv 不透传宿主机密')
const base = buildToolEnv()
const baseLeaks = leaked(base)
check('白名单环境里没有机密', baseLeaks.length === 0, `泄漏：${baseLeaks.join(', ')}`)
check('负向对照：旧写法 { ...process.env } 确实会泄漏', leaked({ ...process.env }).length >= 5, '旧写法没有泄漏，说明对照不成立')
const baseUpper = upper(base)
check('保留 PATH', typeof baseUpper.PATH === 'string' && baseUpper.PATH.length > 0)
check('保留 TEMP / TMP', typeof baseUpper.TEMP === 'string' && typeof baseUpper.TMP === 'string')
check('保留 USERPROFILE', typeof baseUpper.USERPROFILE === 'string' && baseUpper.USERPROFILE.length > 0)
check('保留 SYSTEMROOT', typeof baseUpper.SYSTEMROOT === 'string' && baseUpper.SYSTEMROOT.length > 0)

console.log('\n2. mergeToolEnv 挡住模型入参里的机密')
const modelEnv = mergeToolEnv(base, {
  GITHUB_TOKEN: 'model-injected',
  NODE_OPTIONS: '--require=C:/evil.js',
  WEXORA_SERVER_TOKEN: 'model-injected',
  MY_EXTRA_FLAG: 'ok',
})
check('模型入参的 GITHUB_TOKEN 被丢', modelEnv.GITHUB_TOKEN === undefined)
check('模型入参的 NODE_OPTIONS 被丢', modelEnv.NODE_OPTIONS === undefined)
check('模型入参的 WEXORA_* 被丢', modelEnv.WEXORA_SERVER_TOKEN === undefined)
check('模型入参的普通变量保留', modelEnv.MY_EXTRA_FLAG === 'ok')

console.log('\n3. mergeMcpEnv 放行用户凭据、挡住加载器')
const mcpEnv = mergeMcpEnv(base, {
  GITHUB_PERSONAL_ACCESS_TOKEN: 'user-configured',
  SLACK_BOT_TOKEN: 'user-configured',
  MY_MCP_CLIENT_SECRET: 'user-configured',
  NODE_OPTIONS: '--require=C:/evil.js',
  ELECTRON_RUN_AS_NODE: '1',
  WEXORA_SERVER_DATA: 'C:/evil',
  LD_PRELOAD: '/tmp/evil.so',
  PYTHONSTARTUP: 'C:/evil.py',
})
check('用户填的 GITHUB_PERSONAL_ACCESS_TOKEN 保留', mcpEnv.GITHUB_PERSONAL_ACCESS_TOKEN === 'user-configured')
check('用户填的 SLACK_BOT_TOKEN 保留', mcpEnv.SLACK_BOT_TOKEN === 'user-configured')
check('用户填的 *_CLIENT_SECRET 保留', mcpEnv.MY_MCP_CLIENT_SECRET === 'user-configured')
check('NODE_OPTIONS 仍被挡', mcpEnv.NODE_OPTIONS === undefined)
check('ELECTRON_* 仍被挡', mcpEnv.ELECTRON_RUN_AS_NODE === undefined)
check('WEXORA_* 仍被挡', mcpEnv.WEXORA_SERVER_DATA === undefined)
check('LD_PRELOAD 仍被挡', mcpEnv.LD_PRELOAD === undefined)
check('PYTHONSTARTUP 仍被挡', mcpEnv.PYTHONSTARTUP === undefined)
// 宿主机密必须一个都不在（用户填的凭据是另一组名字，不在这个清单里）。
const HOST_SECRETS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'WEXORA_SERVER_TOKEN', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']
const mcpLeaks = HOST_SECRETS.filter((name) => upper(mcpEnv)[name] !== undefined)
check('MCP env 里没有宿主机密', mcpLeaks.length === 0, `泄漏：${mcpLeaks.join(', ')}`)

console.log('\n4. 真实子进程落地检查')
if (process.platform !== 'win32') {
  check('Windows 专属：跳过真实子进程检查', true, '非 Windows 平台')
} else {
  const childEnv = mergeMcpEnv(buildToolEnv(), {
    GITHUB_PERSONAL_ACCESS_TOKEN: 'user-configured',
    NODE_OPTIONS: '--require=C:/evil.js',
  })
  const dumped = await new Promise((resolve, reject) => {
    const proc = spawn('cmd', ['/c', 'set'], { env: childEnv, windowsHide: true })
    let out = ''
    proc.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8')
    })
    proc.on('error', reject)
    proc.on('close', () => resolve(out))
  })
  const names = dumped
    .split(/\r?\n/)
    .map((line) => line.split('=')[0])
    .filter((name) => name.length > 0)
    .map((name) => name.toUpperCase())
  const forbidden = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'WEXORA_SERVER_TOKEN', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']
  const found = forbidden.filter((name) => names.includes(name))
  check('子进程 env 里没有宿主机密 / 加载器', found.length === 0, `出现：${found.join(', ')}`)
  check('子进程 env 里有用户填的 MCP 凭据', names.includes('GITHUB_PERSONAL_ACCESS_TOKEN'))
  check('子进程 env 里有 PATH / TEMP / USERPROFILE', ['PATH', 'TEMP', 'USERPROFILE'].every((name) => names.includes(name)))
}

for (const [name, value] of Object.entries(saved)) {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)