/**
 * 内置工具面验证：直接调用 ToolRegistry.run，覆盖每个新工具的正常路径与
 * 越界 / 超时 / 审批 / 解析失败路径。
 *
 * 用法：
 *   node server/scripts/verify-tools.mjs
 *
 * 实现说明：
 *   - registry.ts 是 TypeScript，这里用仓库自带的 esbuild 在内存里打包
 *     （registry + toolPermissions 同一个模块实例，授权账本才互通），
 *     再以 data URL 动态 import，不写任何构建产物。
 *   - 工作区根放在 server/scripts/.verify-tools-workspace-* 下，
 *     测试结束自动清理；不会碰仓库其它目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')

// ---- 用仓库根的 esbuild 打包 TS（内存，不落盘） ----
const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`，或改用已构建的 server/dist。')
  process.exit(2)
}

function loadTsModules(entry, resolveDir) {
  const result = esbuild.buildSync({
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-tools-entry.ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['node:*'],
    target: 'node20',
    logLevel: 'silent',
    // 打包产物以 data: URL 载入，`import.meta.url` 会是 data: scheme，
    // `fileURLToPath` 直接抛 ERR_INVALID_URL_SCHEME。指向一个真实文件，
    // 让 store/paths.ts 之类的模块能正常求出仓库根。
    // 指向 `dist/sandbox/index.js`（而不是 `src/index.ts`）：`findSandboxHelper()`
    // 的第二个候选是 `<here>/../../../shell/launcher/`，只有 `dist/sandbox/`
    // 能回推到仓库根；指到 `src/` 会算出 `D:\shell\launcher\`，辅助进程
    // 永远「找不到」，于是 run_command 静默退回无限制 spawn。
    define: {
      'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'sandbox', 'index.js')).href),
    },
  })
  const code = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
}

const {
  ToolRegistry,
  grantApproval,
  revokeApproval,
  clearApprovals,
  denyTool,
  undenyTool,
  allowTool,
  hasApproval,
  setPermissionRule,
  removePermissionRule,
  evaluatePermissionRules,
  suggestPermissionRule,
  currentToolDeadline,
} =
  await loadTsModules(
    "import { ToolRegistry } from './registry.ts'; export { ToolRegistry };\n" +
      "export * from '../services/toolPermissions.ts';\n",
    path.join(SERVER_ROOT, 'src', 'tools'),
  )

// ---- 小测试框架 ----
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}
async function expectOk(tool, args, name, extra) {
  const result = await registry.run(tool, args)
  const pass = result.isError !== true && (extra === undefined || extra(result))
  check(name, pass, `isError=${result.isError} code=${result.error?.code ?? ''} content=${String(result.content ?? '').slice(0, 100)}`)
  return result
}
async function expectError(tool, args, code, name) {
  const result = await registry.run(tool, args)
  check(name, result.isError === true && result.error?.code === code, `code=${result.error?.code} content=${String(result.content ?? '').slice(0, 100)}`)
  return result
}

// ---- 工作区根（在 server/scripts 下，结束清理） ----
const root = fs.mkdtempSync(path.join(HERE, '.verify-tools-workspace-'))
const registry = new ToolRegistry({}, {}, {}, {}, { root })

const origEnv = { ...process.env }
process.on('exit', () => {
  for (const key of Object.keys(process.env)) {
    if (!(key in origEnv)) delete process.env[key]
  }
  Object.assign(process.env, origEnv)
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
})

// ---- 本地 HTTP 服务（网页工具正常路径） ----
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>T</title><style>.x{}</style></head><body><h1>标题</h1><script>bad()</script><p>正文段落</p></body></html>')
    return
  }
  if (url.pathname === '/search') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [
      { title: '结果一', url: 'https://example.com/1', snippet: '摘要一' },
      { title: '结果二', url: 'https://example.com/2', snippet: '摘要二' },
    ] }))
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const localPage = `http://127.0.0.1:${port}/page`
const localSearch = `http://127.0.0.1:${port}/search`

// ---- 准备文件 ----
fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
fs.writeFileSync(path.join(root, 'a.txt'), 'alpha\nbeta\ngamma\n')
fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'beta 再会\n')
fs.writeFileSync(path.join(root, 'code.py'), 'def beta():\n    return 42\n')
fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]))

clearApprovals()

// ---- 工具清单 ----
const names = registry.list().map((tool) => tool.name)
for (const legacy of ['skill', 'job_start', 'job_list', 'job_output', 'job_kill', 'workflow_list', 'workflow_run', 'workflow_status']) {
  check(`既有工具仍在：${legacy}`, names.includes(legacy))
}
for (const core of ['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'search_text', 'run_command', 'web_fetch', 'web_search', 'json_output']) {
  check(`新工具已注册：${core}`, names.includes(core))
}
const withPerms = registry.listWithPermissions()
const writePerm = withPerms.find((item) => item.name === 'write_file')
check('listWithPermissions 带审批信息', writePerm !== undefined && writePerm.approval === 'always' && writePerm.category === 'write')

// ---- 未知工具 / 白名单 ----
await expectError('nope_not_a_tool', {}, 'UNKNOWN_TOOL', '未知工具回 UNKNOWN_TOOL')
denyTool('read_file')
await expectError('read_file', { path: 'a.txt' }, 'TOOL_DENIED', '拒绝名单拦下 read_file')
allowTool('read_file')
await expectError('read_file', { path: 'a.txt' }, 'TOOL_DENIED', 'allowTool 不覆盖 deny（拒绝优先）')
undenyTool('read_file')
await expectOk('read_file', { path: 'a.txt' }, '解除拒绝后 read_file 恢复')

// ---- read_file ----
const read = await expectOk('read_file', { path: 'a.txt' }, 'read_file 正常读取', (r) => r.content === 'alpha\nbeta\ngamma\n')
check('read_file 结构化输出带字节信息', typeof read.output?.total_bytes === 'number' && read.output.path === path.join(root, 'a.txt'))
await expectOk('read_file', { path: 'a.txt', offset: 6, max_bytes: 4 }, 'read_file 分页读取', (r) => r.content.startsWith('beta') && r.output.truncated === true)
await expectError('read_file', { path: '../outside.txt' }, 'PATH_OUT_OF_BOUNDS', 'read_file 越界拒绝')
await expectError('read_file', { path: 'missing.txt' }, 'FILE_NOT_FOUND', 'read_file 文件不存在')
await expectError('read_file', { path: 'bin.dat' }, 'NOT_A_TEXT_FILE', 'read_file 二进制拒绝')

// ---- write_file / edit_file（需审批） ----
await expectError('write_file', { path: 'out.txt', content: 'x' }, 'TOOL_APPROVAL_REQUIRED', 'write_file 未授权回 TOOL_APPROVAL_REQUIRED')
check('授权账本可读', hasApproval('write_file') === false)
grantApproval('write_file')
const wrote = await expectOk('write_file', { path: 'out.txt', content: '第一行\n第二行\n' }, 'write_file 授权后写入', (r) => fs.existsSync(path.join(root, 'out.txt')))
check('write_file 落盘内容正确', fs.readFileSync(path.join(root, 'out.txt'), 'utf-8') === '第一行\n第二行\n')
await expectOk('write_file', { path: 'out.txt', content: '追加\n', append: true }, 'write_file 追加写入', (r) => fs.readFileSync(path.join(root, 'out.txt'), 'utf-8').endsWith('追加\n'))
await expectError('write_file', { path: '../escape.txt', content: 'x' }, 'PATH_OUT_OF_BOUNDS', 'write_file 越界拒绝')
revokeApproval('write_file')
await expectError('write_file', { path: 'out2.txt', content: 'x' }, 'TOOL_APPROVAL_REQUIRED', 'write_file 撤销授权后再次拦截')

await expectError('edit_file', { path: 'out.txt', old_string: '第一行', new_string: '首行' }, 'TOOL_APPROVAL_REQUIRED', 'edit_file 未授权回 TOOL_APPROVAL_REQUIRED')
grantApproval('edit_file')
await expectOk('edit_file', { path: 'out.txt', old_string: '第一行', new_string: '首行' }, 'edit_file 正常替换', (r) => fs.readFileSync(path.join(root, 'out.txt'), 'utf-8').startsWith('首行'))
await expectError('edit_file', { path: 'out.txt', old_string: '行', new_string: 'X' }, 'OLD_STRING_AMBIGUOUS', 'edit_file 歧义拒绝')
await expectOk('edit_file', { path: 'out.txt', old_string: '行', new_string: 'X', replace_all: true }, 'edit_file replace_all', () => true)
await expectError('edit_file', { path: '../escape.txt', old_string: 'a', new_string: 'b' }, 'PATH_OUT_OF_BOUNDS', 'edit_file 越界拒绝')

// ---- list_dir ----
const listed = await expectOk('list_dir', { path: '.' }, 'list_dir 正常列出', (r) => Array.isArray(r.output?.entries))
check('list_dir 含 a.txt', listed.output.entries.some((item) => item.name === 'a.txt'))
await expectOk('list_dir', { path: '.', recursive: true }, 'list_dir 递归列出', (r) => r.output.entries.some((item) => item.name === path.posix.join('sub', 'b.txt')))
await expectError('list_dir', { path: '../' }, 'PATH_OUT_OF_BOUNDS', 'list_dir 越界拒绝')

// ---- glob ----
const globbed = await expectOk('glob', { pattern: '**/*.txt' }, 'glob 正常匹配', (r) => r.output.matches.includes('a.txt'))
check('glob 含子目录文件', globbed.output.matches.includes(path.posix.join('sub', 'b.txt')))
await expectOk('glob', { pattern: '*.py' }, 'glob 单星匹配', (r) => r.output.matches.includes('code.py'))
await expectError('glob', { path: '../', pattern: '*.txt' }, 'PATH_OUT_OF_BOUNDS', 'glob 越界拒绝')

// ---- search_text ----
const searched = await expectOk('search_text', { pattern: 'beta' }, 'search_text 字面量搜索', (r) => r.output.count >= 2)
check('search_text 命中 a.txt:2 且 path 为相对 posix', searched.output.results.some((item) => item.path === 'a.txt' && item.abs_path === path.join(root, 'a.txt') && item.line === 2))
await expectOk('search_text', { pattern: 'beta\\s*\\(', glob: '**/*.py', regex: true }, 'search_text 正则 + glob', (r) => r.output.count === 1)
await expectOk('search_text', { pattern: 'BETA', case_sensitive: false }, 'search_text 忽略大小写', (r) => r.output.count >= 2)
await expectError('search_text', { pattern: 'x', path: '../' }, 'PATH_OUT_OF_BOUNDS', 'search_text 越界拒绝')
await expectError('search_text', { pattern: '[' , regex: true }, 'INVALID_REGEX', 'search_text 非法正则')

// ---- run_command ----
await expectError('run_command', { command: 'echo hi' }, 'TOOL_APPROVAL_REQUIRED', 'run_command 未授权回 TOOL_APPROVAL_REQUIRED')
grantApproval('run_command')
// `process.execPath` 在本机是 Electron 壳（`.desktop-bin/node.cmd` 启动），
// 给它传 `-e` 会被当成「启动应用」而不是求值，探针全部拿到空输出。
// 因此优先从 PATH 里挑一个真正的 node.exe。
function resolveNodeBin() {
  try {
    const out = execFileSync('where.exe', ['node'], { encoding: 'utf8', windowsHide: true })
    const real = out
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => /node\.exe$/i.test(item))
    if (real !== undefined) return real
  } catch {
    /* 非 Windows 或没有 where.exe */
  }
  return process.execPath
}
// cmd /c 不带 `/s` 时会剥掉首尾引号，于是 `"D:\nodejs\node.exe" -e "…"` 会被解析成命令名 `D:\nodejs\node.exe"`。
const resolvedNodeBin = resolveNodeBin()
const nodeBin = /\s/.test(resolvedNodeBin) ? JSON.stringify(resolvedNodeBin) : resolvedNodeBin
const ran = await expectOk('run_command', { command: `${nodeBin} -e "process.stdout.write('hello-shell')"` }, 'run_command 正常执行', (r) => r.content === 'hello-shell')
check('run_command 退出码为 0', ran.output.exit_code === 0)
const limited = await expectOk('run_command', {
  command: `${nodeBin} -e "process.stdout.write('x'.repeat(1000))"`,
  max_output_bytes: 100,
}, 'run_command 输出上限', (r) => r.output.truncated === true && r.output.stdout.length === 100)
check('run_command 截断标记', limited.output.truncated === true)
const timedOut = await expectError('run_command', {
  command: `${nodeBin} -e "setTimeout(function(){}, 5000)"`,
  timeout_ms: 300,
}, 'TIMEOUT', 'run_command 超时杀进程')
check('run_command 超时标记', timedOut.output?.timed_out === true)
await expectError('run_command', { command: `${nodeBin} -e "process.exit(3)"` }, 'COMMAND_FAILED', 'run_command 非 0 退出码回错误')
await expectError('run_command', { command: 'echo hi', cwd: '../' }, 'PATH_OUT_OF_BOUNDS', 'run_command 越界 cwd 拒绝')

// ---- P0-5：工具子进程环境变量白名单 ----
process.env.WEXORA_SECRET_TEST = 'leaked-secret'
const envProbe = `${nodeBin} -e "process.stdout.write(process.env.WEXORA_SECRET_TEST || 'EMPTY')"`
const leaked = await expectOk('run_command', { command: envProbe }, 'P0-5 内部 WEXORA_* 不透传', (r) => r.content === 'EMPTY')
check('P0-5 WEXORA_* 被丢弃', leaked.content === 'EMPTY')
const pathProbe = `${nodeBin} -e "process.stdout.write(process.env.PATH ? 'HAS_PATH' : 'NO_PATH')"`
const hasPath = await expectOk('run_command', { command: pathProbe }, 'P0-5 PATH 保留', (r) => r.content === 'HAS_PATH')
check('P0-5 PATH 在白名单内', hasPath.content === 'HAS_PATH')
const injected = await expectOk('run_command', {
  command: `${nodeBin} -e "process.stdout.write(process.env.WEXORA_SECRET_TEST || 'EMPTY')"`,
  env: { WEXORA_SECRET_TEST: 'from-args' },
}, 'P0-5 入参 env 不能注入被拒绝的变量', (r) => r.content === 'EMPTY')
check('P0-5 入参 env 拒绝项被丢弃', injected.content === 'EMPTY')
// 普通自定义变量：默认丢弃，显式放行后可见。
process.env.MY_CUSTOM_VAR = 'custom-value'
const customProbe = `${nodeBin} -e "process.stdout.write(process.env.MY_CUSTOM_VAR || 'EMPTY')"`
const customHidden = await expectOk('run_command', { command: customProbe }, 'P0-5 未放行变量默认丢弃', (r) => r.content === 'EMPTY')
check('P0-5 自定义变量默认丢弃', customHidden.content === 'EMPTY')
process.env.WEXORA_TOOL_ENV_ALLOW = 'MY_CUSTOM_VAR'
const allowedExtra = await expectOk('run_command', { command: customProbe }, 'P0-5 WEXORA_TOOL_ENV_ALLOW 可放行', (r) => r.content === 'custom-value')
check('P0-5 显式放行生效', allowedExtra.content === 'custom-value')
// 即使显式放行，带秘密语义的变量名仍然被拒。
process.env.MY_API_KEY = 'should-not-leak'
process.env.WEXORA_TOOL_ENV_ALLOW = 'MY_API_KEY'
const secretProbe = `${nodeBin} -e "process.stdout.write(process.env.MY_API_KEY || 'EMPTY')"`
const secretBlocked = await expectOk('run_command', { command: secretProbe }, 'P0-5 秘密变量名即使放行也拒绝', (r) => r.content === 'EMPTY')
check('P0-5 秘密变量名强制拒绝', secretBlocked.content === 'EMPTY')
delete process.env.WEXORA_TOOL_ENV_ALLOW
delete process.env.WEXORA_SECRET_TEST
delete process.env.MY_CUSTOM_VAR
delete process.env.MY_API_KEY

// ---- P0-4：参数级权限规则 ----
const ruleIds = []
function addRule(input) {
  const rule = setPermissionRule(input)
  ruleIds.push(rule.id)
  return rule
}
function effectOf(tool, args) {
  return evaluatePermissionRules(tool, args)?.effect
}
try {
  // commandName：按命令名放行 / 拒绝，而不是整条命令文本。
  addRule({ tool: 'run_command', effect: 'deny', field: 'commandName', pattern: 'rm' })
  check('P0-4 commandName 命中带参数的命令', effectOf('run_command', { command: 'rm -rf /tmp/x' }) === 'deny')
  check('P0-4 commandName 不误伤同前缀命令', effectOf('run_command', { command: 'rmdir /tmp/x' }) !== 'deny')
  check('P0-4 commandName 支持路径形式', effectOf('run_command', { command: '/bin/rm -rf /tmp/x' }) === 'deny')

  // flag：只拒绝带特定 flag 的调用。
  addRule({ tool: 'run_command', effect: 'deny', field: 'flag', pattern: '--force' })
  check('P0-4 flag 命中 --force', effectOf('run_command', { command: 'git push --force origin main' }) === 'deny')
  check('P0-4 flag 不误伤普通调用', effectOf('run_command', { command: 'git push origin main' }) !== 'deny')

  // pathPrefix：目录级放行 / 拒绝，且不误伤同前缀目录。
  addRule({ tool: 'write_file', effect: 'deny', field: 'pathPrefix', pattern: '/repo/src' })
  check('P0-4 pathPrefix 命中子文件', effectOf('write_file', { path: '/repo/src/a.ts' }) === 'deny')
  check('P0-4 pathPrefix 命中目录本身', effectOf('write_file', { path: '/repo/src' }) === 'deny')
  check('P0-4 pathPrefix 不误伤同前缀目录', effectOf('write_file', { path: '/repo/srcx/a.ts' }) !== 'deny')

  // urlHost：按主机名放行 / 拒绝。
  addRule({ tool: 'web_fetch', effect: 'deny', field: 'urlHost', pattern: 'evil.example' })
  check('P0-4 urlHost 命中', effectOf('web_fetch', { url: 'https://evil.example/a?b=1' }) === 'deny')
  check('P0-4 urlHost 不误伤', effectOf('web_fetch', { url: 'https://good.example/a' }) !== 'deny')

  // deny > ask > allow 的优先级在参数级规则上同样成立。
  addRule({ tool: 'run_command', effect: 'allow', field: 'commandName', pattern: 'git' })
  addRule({ tool: 'run_command', effect: 'ask', field: 'flag', pattern: 'push' })
  check('P0-4 deny 优先于 allow', effectOf('run_command', { command: 'git push --force' }) === 'deny')
  check('P0-4 ask 优先于 allow', effectOf('run_command', { command: 'git push' }) === 'ask')
  check('P0-4 allow 命中无冲突命令', effectOf('run_command', { command: 'git status' }) === 'allow')

  // suggestPermissionRule：审批 UI 的「记住这次选择」。
  const cmdSuggestion = suggestPermissionRule('run_command', { command: 'npm run build' }, 'allow')
  check('P0-4 建议规则：命令取命令名', cmdSuggestion?.field === 'commandName' && cmdSuggestion.pattern === 'npm', JSON.stringify(cmdSuggestion))
  const pathSuggestion = suggestPermissionRule('write_file', { path: '/repo/src/a.ts' }, 'allow')
  check('P0-4 建议规则：文件取目录', pathSuggestion?.field === 'pathPrefix' && pathSuggestion.pattern === '/repo/src', JSON.stringify(pathSuggestion))
  const urlSuggestion = suggestPermissionRule('web_fetch', { url: 'https://docs.example/x' }, 'allow')
  check('P0-4 建议规则：URL 取主机名', urlSuggestion?.field === 'urlHost' && urlSuggestion.pattern === 'docs.example', JSON.stringify(urlSuggestion))
} finally {
  for (const id of ruleIds) removePermissionRule(id)
}

// ---- web_fetch ----
await expectError('web_fetch', { url: localPage }, 'TOOL_APPROVAL_REQUIRED', 'web_fetch 未授权回 TOOL_APPROVAL_REQUIRED')
grantApproval('web_fetch')
await expectError('web_fetch', { url: 'not a url' }, 'INVALID_ARGUMENTS', 'web_fetch 非法 URL')
await expectError('web_fetch', { url: 'ftp://example.com/x' }, 'INVALID_ARGUMENTS', 'web_fetch 非 http(s) 拒绝')
await expectError('web_fetch', { url: 'http://127.0.0.1:1/' }, 'NETWORK_BLOCKED', 'web_fetch 内网地址拒绝')
process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = '1'
const page = await expectOk('web_fetch', { url: localPage }, 'web_fetch 正常抓取', (r) => r.output.status === 200)
check('web_fetch HTML 转文本', page.content.includes('正文段落') && !page.content.includes('bad()'))
delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS

// ---- web_search ----
await expectError('web_search', { query: 'x' }, 'TOOL_APPROVAL_REQUIRED', 'web_search 未授权回 TOOL_APPROVAL_REQUIRED')
grantApproval('web_search')
process.env.WEXORA_WEB_SEARCH_PROVIDER = 'none'
await expectError('web_search', { query: 'x' }, 'SEARCH_PROVIDER_UNCONFIGURED', 'web_search provider=none 明确报错')
process.env.WEXORA_WEB_SEARCH_PROVIDER = 'endpoint'
process.env.WEXORA_WEB_SEARCH_ENDPOINT = localSearch
await expectError('web_search', { query: 'x' }, 'NETWORK_BLOCKED', 'web_search 内网端点默认拒绝')
process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS = '1'
const search = await expectOk('web_search', { query: '测试', top_k: 2 }, 'web_search 端点正常返回', (r) => r.output.count === 2 && r.output.results[0].title === '结果一')
check('web_search 结果结构', search.output.provider === 'endpoint' && search.output.query === '测试')
delete process.env.WEXORA_TOOL_ALLOW_PRIVATE_HOSTS
delete process.env.WEXORA_WEB_SEARCH_PROVIDER
delete process.env.WEXORA_WEB_SEARCH_ENDPOINT

// ---- json_output ----
await expectOk('json_output', { value: '{"a":1}' }, 'json_output 解析', (r) => r.output.data.a === 1)
await expectOk('json_output', { value: '```json\n{"a":1}\n```' }, 'json_output 去围栏', (r) => r.output.data.a === 1)
await expectOk('json_output', {
  value: '{"a":1}',
  schema: { type: 'object', required: ['a'], properties: { a: { type: 'number' } } },
}, 'json_output schema 通过', (r) => r.output.schema_validated === true)
await expectError('json_output', { value: '{bad' }, 'INVALID_JSON', 'json_output 非法 JSON')
await expectError('json_output', {
  value: '{"a":"x"}',
  schema: { type: 'object', required: ['a'], properties: { a: { type: 'number' } } },
}, 'SCHEMA_MISMATCH', 'json_output schema 不匹配')

// ---- G-2：工具结果 spill（超限落盘，不再静默丢弃） ----
// 旧行为：`run_command` 等输出超 `max_output_bytes` 后**直接丢弃**，只留一行
// 「请调大 max_output_bytes」，数据永久丢失、模型只能重跑一次。
const spillRoot = fs.mkdtempSync(path.join(HERE, '.verify-spill-'))
process.env.WEXORA_SPILL_ROOT = spillRoot
process.env.WEXORA_TOOL_RESULT_MAX_BYTES = '200'
const bigText = `HEAD-MARKER\n${'x'.repeat(5000)}\nTAIL-MARKER\n`
registry.register({
  name: '__spill_probe',
  description: 'verify: 返回一段超限输出',
  inputSchema: { type: 'object', properties: {} },
  run: async () => ({ content: bigText }),
})
const spilled = await registry.run('__spill_probe', {})
check('G-2 超限结果带 [spill] 预览标记', spilled.content.includes('[spill]'), spilled.content.slice(0, 80))
check('G-2 预览保留 head', spilled.content.includes('HEAD-MARKER'))
check('G-2 预览保留 tail（结论不被截掉）', spilled.content.includes('TAIL-MARKER'))
check(
  'G-2 给出落盘路径',
  typeof spilled.output?.spill_path === 'string' && spilled.output.spill_path.length > 0,
  JSON.stringify(spilled.output ?? {}),
)
check('G-2 spilled_bytes 是全文大小', spilled.output?.spilled_bytes === Buffer.byteLength(bigText), String(spilled.output?.spilled_bytes))
check('G-2 预览含取回指引', spilled.content.includes('read_file') && spilled.content.includes('grep'))
if (typeof spilled.output?.spill_path === 'string') {
  const onDisk = fs.existsSync(spilled.output.spill_path) ? fs.readFileSync(spilled.output.spill_path, 'utf8') : ''
  check('G-2 全文已完整落盘', onDisk === bigText, `disk=${onDisk.length} mem=${Buffer.byteLength(bigText)}`)
  check('G-2 spill 落在会话目录内', path.dirname(spilled.output.spill_path).startsWith(path.resolve(spillRoot)), spilled.output.spill_path)
}

// 未超限不 spill（对照组）。
process.env.WEXORA_TOOL_RESULT_MAX_BYTES = String(1024 * 1024)
const notSpilled = await registry.run('__spill_probe', {})
check(
  'G-2 未超限不 spill',
  !notSpilled.content.includes('[spill]') && notSpilled.output?.spill_path === undefined,
  JSON.stringify(notSpilled.output ?? {}),
)

// 上限 0 = 关闭 spill。
process.env.WEXORA_TOOL_RESULT_MAX_BYTES = '0'
const spillOff = await registry.run('__spill_probe', {})
check('G-2 上限 0 关闭 spill', !spillOff.content.includes('[spill]'), spillOff.content.slice(0, 60))

// `read_file` 不参与 spill（否则形成 read → spill → read again 循环）。
fs.writeFileSync(path.join(root, 'big.txt'), `${'y'.repeat(4000)}\n`, 'utf8')
process.env.WEXORA_TOOL_RESULT_MAX_BYTES = '200'
const bigRead = await registry.run('read_file', { path: 'big.txt' })
check('G-2 read_file 不参与 spill', !bigRead.content.includes('[spill]') && bigRead.output?.spill_path === undefined, bigRead.content.slice(0, 60))
process.env.WEXORA_TOOL_RESULT_MAX_BYTES = String(1024 * 1024)

// 落盘内容可被 read_file 直接取回（spill 不是死文件）。
if (typeof spilled.output?.spill_path === 'string') {
  const back = await registry.run('read_file', { path: spilled.output.spill_path })
  check('G-2 spill 文件可被 read_file 取回', back.isError !== true, `isError=${back.isError} code=${back.error?.code ?? ''}`)
}

// ---- G-4：工具调用超时强制（TOOL_TIMEOUT） ----
// 旧行为：没有统一预算，模型传错参数 / 工具挂住时，一次工具调用能占满整轮。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let seenDeadline
registry.register({
  name: '__timeout_probe',
  description: 'verify: 永不返回',
  inputSchema: { type: 'object', properties: {} },
  timeoutMs: 150,
  run: async () => {
    seenDeadline = currentToolDeadline()
    await sleep(5_000)
    return { content: 'LATE' }
  },
})
const started = Date.now()
const timedOutProbe = await registry.run('__timeout_probe', {})
const elapsed = Date.now() - started
check('G-4 超时返回 TOOL_TIMEOUT', timedOutProbe.isError === true && timedOutProbe.error?.code === 'TOOL_TIMEOUT', `code=${timedOutProbe.error?.code}`)
check('G-4 在预算附近返回（不是等工具自己结束）', elapsed < 2_000, `elapsed=${elapsed}ms`)
check(
  'G-4 工具内能读到截止时间',
  seenDeadline?.timeoutMs === 150 && seenDeadline?.tool === '__timeout_probe',
  JSON.stringify({ timeoutMs: seenDeadline?.timeoutMs, tool: seenDeadline?.tool }),
)
check('G-4 截止时间信号已 abort', seenDeadline?.signal?.aborted === true, String(seenDeadline?.signal?.aborted))

// 没有 timeoutMs 的工具不受影响（对照组）。
registry.register({
  name: '__no_timeout_probe',
  description: 'verify: 正常返回',
  inputSchema: { type: 'object', properties: {} },
  run: async () => {
    await sleep(20)
    return { content: 'OK' }
  },
})
const noTimeout = await registry.run('__no_timeout_probe', {})
check('G-4 无 timeoutMs 的工具正常返回', noTimeout.isError !== true && noTimeout.content === 'OK', noTimeout.content)

// 内置默认表覆盖 `run_command`（不指定 timeoutMs 也有预算）。
check('G-4 内置默认表覆盖 run_command', registry.list().some((tool) => tool.name === 'run_command'))

// env 上限收紧（声明 150ms，被压到 60ms）。
process.env.WEXORA_TOOL_TIMEOUT_MS = '60'
const started2 = Date.now()
const capped = await registry.run('__timeout_probe', {})
const elapsed2 = Date.now() - started2
check('G-4 WEXORA_TOOL_TIMEOUT_MS 收紧预算', capped.error?.code === 'TOOL_TIMEOUT' && elapsed2 < 1_000, `code=${capped.error?.code} elapsed=${elapsed2}ms`)
delete process.env.WEXORA_TOOL_TIMEOUT_MS

// ---- G-5：读前写 / 新鲜度护栏（FS_NOT_OBSERVED / FS_STALE） ----
// 旧行为：只有可选 `expected_hash`，模型不传就无保护 —— 凭陈旧记忆覆盖别的
// 进程刚写的文件，且不留痕。现在写既有文件前必须先观测过，且观测后文件不能变。
// write_file / edit_file 的审批在上一节被 revoke，这里重新授权。
grantApproval('write_file')
grantApproval('edit_file')
const g5 = path.join(root, 'g5')
fs.mkdirSync(g5, { recursive: true })
const g5path = (name) => path.join(g5, name)

fs.writeFileSync(g5path('existing.txt'), 'created-by-test\n', 'utf8')
await expectError('write_file', { path: 'g5/existing.txt', content: 'overwrite\n' }, 'FS_NOT_OBSERVED', 'G-5 未观测的既有文件拒绝写入')

await expectOk('read_file', { path: 'g5/existing.txt' }, 'G-5 先观测', () => true)
await expectOk('write_file', { path: 'g5/existing.txt', content: 'overwritten-by-agent\n' }, 'G-5 观测后允许写入', () =>
  fs.readFileSync(g5path('existing.txt'), 'utf8') === 'overwritten-by-agent\n',
)

// 观测后被外部改动 → FS_STALE。
fs.writeFileSync(g5path('stale.txt'), 'v1\n', 'utf8')
await registry.run('read_file', { path: 'g5/stale.txt' })
fs.writeFileSync(g5path('stale.txt'), 'v2-written-by-another-process-and-longer\n', 'utf8')
await expectError('write_file', { path: 'g5/stale.txt', content: 'v3\n' }, 'FS_STALE', 'G-5 观测后被改动拒绝写入')

// 新建文件不需要观测。
await expectOk('write_file', { path: 'g5/brand-new.txt', content: 'fresh\n' }, 'G-5 新建文件不要求观测', () => fs.readFileSync(g5path('brand-new.txt'), 'utf8') === 'fresh\n')

// `edit_file` 同样受护栏约束。
fs.writeFileSync(g5path('edited.txt'), 'alpha\n', 'utf8')
await expectError('edit_file', { path: 'g5/edited.txt', old_string: 'alpha', new_string: 'beta' }, 'FS_NOT_OBSERVED', 'G-5 edit_file 未观测拒绝')
await registry.run('read_file', { path: 'g5/edited.txt' })
await expectOk('edit_file', { path: 'g5/edited.txt', old_string: 'alpha', new_string: 'beta' }, 'G-5 edit_file 观测后允许', () =>
  fs.readFileSync(g5path('edited.txt'), 'utf8').includes('beta'),
)

// 逃生开关：WEXORA_FS_OBSERVATION=0 关闭护栏（显式降级，不是默认）。
process.env.WEXORA_FS_OBSERVATION = '0'
fs.writeFileSync(g5path('switch.txt'), 'a\n', 'utf8')
const switchOff = await registry.run('write_file', { path: 'g5/switch.txt', content: 'b\n' })
check('G-5 WEXORA_FS_OBSERVATION=0 关闭护栏', switchOff.isError !== true && fs.readFileSync(g5path('switch.txt'), 'utf8') === 'b\n', `code=${switchOff.error?.code}`)
delete process.env.WEXORA_FS_OBSERVATION

// 护栏关闭期间不写观测台账，重新开启后仍然拦得住。
fs.writeFileSync(g5path('reopen.txt'), 'a\n', 'utf8')
await expectError('write_file', { path: 'g5/reopen.txt', content: 'b\n' }, 'FS_NOT_OBSERVED', 'G-5 重新开启后仍拦得住')

// ---- T-15：行号模式流式按真实行号读取 300KB 文件 ----
{
  const bigName = 'big-3000.txt'
  const lines = Array.from({ length: 3000 }, (_, i) => 'L' + String(i + 1).padStart(4, '0') + '-' + 'x'.repeat(89))
  fs.writeFileSync(path.join(root, bigName), lines.join('\n') + '\n', 'utf8')
  const r = await expectOk(
    'read_file',
    { path: bigName, start_line: 2000, max_lines: 10 },
    'T-15 大文件 start_line=2000 精确命中',
    (res) => res.output?.start_line === 2000 && res.output?.end_line === 2009 && res.output?.total_lines === 3000,
  )
  check('T-15 第 2000 行内容与文件一致', r.content.startsWith('2000\t' + lines[1999]), r.content.slice(0, 80))
  check('T-15 包含第 2009 行且截断提示续读 2010', r.content.includes('2009\t' + lines[2008]) && r.content.includes('start_line=2010'), r.content.slice(-140))
  const tailR = await expectOk('read_file', { path: bigName, start_line: 2998, max_lines: 10 }, 'T-15 尾部不越界重复', (res) =>
    res.output?.start_line === 2998 && res.output?.end_line === 3000 && res.output?.total_lines === 3000 && res.output?.truncated === false)
  check('T-15 尾部包含 2998 与 3000', tailR.content.includes('2998\t' + lines[2997]) && tailR.content.includes('3000\t' + lines[2999]))
  const beyond = await registry.run('read_file', { path: bigName, start_line: 5000, max_lines: 5 })
  check('T-15 超总行数不夹回最后一行', beyond.isError !== true && beyond.output.start_line === 5000 && beyond.output.end_line === 4999 && !String(beyond.content).includes('3000\t'), String(beyond.content))
}

// ---- T-16：search_text ReDoS 超时终止 + 相对路径 ----
{
  fs.writeFileSync(path.join(root, 'redos.txt'), 'a'.repeat(60_000) + 'b\n', 'utf8')
  const redosPattern = '(a+)+' + String.fromCharCode(36)
  const t0 = Date.now()
  const r = await registry.run('search_text', { pattern: redosPattern, path: 'redos.txt', regex: true, timeout_ms: 800 })
  const elapsed = Date.now() - t0
  check('T-16 ReDoS 在 5s 内返回 TIMEOUT', r.isError === true && r.error?.code === 'TIMEOUT' && elapsed < 5000, 'code=' + r.error?.code + ' elapsed=' + elapsed + 'ms')
  const normal = await registry.run('search_text', { pattern: 'beta' })
  check('T-16 search_text 返回相对 path 且无盘符前缀', normal.isError !== true && normal.output.results.length > 0 &&
    normal.output.results.every((it) => !/^[A-Za-z]:[\\/]/.test(it.path) && !it.path.startsWith('/') && typeof it.abs_path === 'string'), JSON.stringify(normal.output?.results?.slice(0, 2)))
}

// ---- 汇总 ----
server.close()
let failed = 0
for (const row of results) {
  if (!row.ok) failed += 1
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}${row.detail && !row.ok ? `  — ${row.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
