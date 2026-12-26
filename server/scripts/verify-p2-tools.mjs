/**
 * P2 工具面验证。
 *
 * 用法：
 *   node server/scripts/verify-p2-tools.mjs
 *
 * 覆盖：
 *   1. P2-1 apply_patch：Codex 风格补丁解析、多文件原子应用、失败回滚；
 *   2. P2-2 事务写入：write_file / edit_file 走临时文件 + rename；
 *   3. P2-6 wait_for_change：文件变化 / 端口就绪 / 超时；
 *   4. P2-12 自定义工具 schema 校验（注册期 + 调用期）；
 *   5. P2-5 语义索引与检索；
 *   6. P2-7 notebook 单元格（增删改 + 跨格变量延续）；
 *   7. P2-4 run_command background 转后台任务。
 *
 * 实现说明：TS 源码用仓库自带的 esbuild 在内存里打包（与 verify-tools.mjs
 * 同一套做法），工作区放在临时目录。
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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-p2-tools-'))
process.env.WEXORA_SERVER_DATA = path.join(tmp, 'data')

const require = createRequire(import.meta.url)
let esbuild
try {
  esbuild = require(require.resolve('esbuild', { paths: [REPO_ROOT] }))
} catch {
  console.error('找不到 esbuild（仓库 devDependencies 经 vite 间接安装）。请先 `npm install`。')
  process.exit(2)
}

function loadTs(entry, resolveDir) {
  const result = esbuild.buildSync({
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-p2-entry.ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['node:*'],
    target: 'node20',
    logLevel: 'silent',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'dist', 'services', 'index.js')).href) },
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { ToolRegistry, grantApproval } = await loadTs(
  "import { ToolRegistry } from './registry.ts'; export { ToolRegistry };\n" +
    "export * from '../services/toolPermissions.ts';\n",
  path.join(SERVER_ROOT, 'src', 'tools'),
)
const patch = await loadTs("export * from './patch.ts';\n", path.join(SERVER_ROOT, 'src', 'tools'))
const schema = await loadTs("export * from './schema.ts';\n", path.join(SERVER_ROOT, 'src', 'tools'))
const codeIndex = await loadTs("export * from './codeIndex.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
const notebooks = await loadTs("export * from './notebooks.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const root = path.join(tmp, 'workspace')
fs.mkdirSync(root, { recursive: true })

function write(relative, content) {
  const target = path.join(root, relative)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
}

function read(relative) {
  return fs.readFileSync(path.join(root, relative), 'utf8')
}

try {
  // ---------------------------------------------------------------- P2-1
  write('a.ts', 'const a = 1\nconst b = 2\n')
  write('b.ts', 'export const c = 3\n')

  const parsed = patch.parsePatch([
    '*** Begin Patch',
    '*** Update File: a.ts',
    '@@',
    ' const a = 1',
    '-const b = 2',
    '+const b = 20',
    '*** Add File: c.ts',
    '+export const d = 4',
    '*** Delete File: b.ts',
    '*** End Patch',
  ].join('\n'))
  check('P2-1 解析出 3 个变更', parsed.ops.length === 3, JSON.stringify(parsed.ops))
  check('P2-1 Update 解析出 old/new', parsed.ops[0]?.oldString === 'const a = 1\nconst b = 2' && parsed.ops[0]?.newString === 'const a = 1\nconst b = 20', JSON.stringify(parsed.ops[0]))
  check('P2-1 Add 解析出 content', parsed.ops[1]?.content === 'export const d = 4\n', JSON.stringify(parsed.ops[1]))
  check('P2-1 Delete 标记', parsed.ops[2]?.delete === true)

  const applied = patch.applyChangesAtomically(root, parsed.ops, (input) => path.join(root, input))
  check('P2-1 原子应用 3 个文件', applied.changes.length === 3, String(applied.changes.length))
  check('P2-1 Update 生效', read('a.ts').includes('const b = 20'), read('a.ts'))
  check('P2-1 Add 生效', read('c.ts').includes('export const d = 4'), read('c.ts'))
  check('P2-1 Delete 生效', !fs.existsSync(path.join(root, 'b.ts')))

  // 失败回滚：第二个文件 old_string 不命中，第一个文件必须保持原样。
  write('x.ts', 'X1\n')
  write('y.ts', 'Y1\n')
  let rolledBack = false
  try {
    patch.applyChangesAtomically(
      root,
      [
        { path: 'x.ts', oldString: 'X1', newString: 'X2' },
        { path: 'y.ts', oldString: 'NOT-THERE', newString: 'Y2' },
      ],
      (input) => path.join(root, input),
    )
  } catch {
    rolledBack = true
  }
  check('P2-2 失败时抛错', rolledBack)
  check('P2-2 失败时第一个文件已回滚', read('x.ts') === 'X1\n', JSON.stringify(read('x.ts')))
  check('P2-2 失败时第二个文件未改动', read('y.ts') === 'Y1\n', JSON.stringify(read('y.ts')))

  // ---------------------------------------------------------------- P2-1 工具层
  const registry = new ToolRegistry({}, {}, {
    start: () => ({ id: 'job-test', status: 'running' }),
    list: () => ({ running: 0, total: 0, items: [] }),
  }, {}, { root })
  grantApproval('apply_patch')
  grantApproval('write_file')
  grantApproval('edit_file')
  grantApproval('run_command')
  grantApproval('wait_for_change')

  write('m1.ts', 'one\n')
  write('m2.ts', 'two\n')
  // G-5：apply_patch / write_file 现在要求「先观测再写」（否则 FS_NOT_OBSERVED）。
  // 这里模拟模型的真实流程：先 read_file，再打补丁。
  await registry.run('read_file', { path: 'm1.ts' })
  await registry.run('read_file', { path: 'm2.ts' })
  const patchResult = await registry.run('apply_patch', {
    edits: [
      { path: 'm1.ts', old_string: 'one', new_string: 'ONE' },
      { path: 'm2.ts', old_string: 'two', new_string: 'TWO' },
    ],
  })
  check('P2-1 apply_patch 工具多文件生效', read('m1.ts') === 'ONE\n' && read('m2.ts') === 'TWO\n', `${read('m1.ts')}|${read('m2.ts')}`)
  check('P2-1 apply_patch 返回 diff', typeof patchResult.output?.diffs?.[0] === 'string' && patchResult.output.diffs[0].includes('-one'), JSON.stringify(patchResult.output?.diffs))

  // ---------------------------------------------------------------- P2-6
  write('watch.txt', 'v1')
  const waitPromise = registry.run('wait_for_change', { path: 'watch.txt', timeout_ms: 5_000, interval_ms: 100 })
  setTimeout(() => write('watch.txt', 'v2'), 300)
  const waited = await waitPromise
  check('P2-6 文件变化后返回', waited.isError !== true, JSON.stringify(waited.error))

  const timeoutResult = await registry.run('wait_for_change', { path: 'watch.txt', timeout_ms: 300, interval_ms: 100 })
  check('P2-6 超时返回 WAIT_TIMEOUT', timeoutResult.isError === true && timeoutResult.error?.code === 'WAIT_TIMEOUT', JSON.stringify(timeoutResult.error))

  const probeServer = http.createServer((_req, res) => res.end('ok'))
  await new Promise((resolve) => probeServer.listen(0, '127.0.0.1', resolve))
  const probePort = probeServer.address().port
  const portResult = await registry.run('wait_for_change', { port: probePort, timeout_ms: 3_000, interval_ms: 100 })
  check('P2-6 端口就绪后返回', portResult.isError !== true, JSON.stringify(portResult.error))
  await new Promise((resolve) => probeServer.close(resolve))

  // ---------------------------------------------------------------- P2-12
  check('P2-12 合法 schema 通过', schema.validateSchemaShape({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }) === undefined)
  check('P2-12 未知 type 被拒', schema.validateSchemaShape({ type: 'strin' }) !== undefined, String(schema.validateSchemaShape({ type: 'strin' })))
  check('P2-12 required 非数组被拒', schema.validateSchemaShape({ type: 'object', required: 'a' }) !== undefined)
  check('P2-12 入参缺必填被拒', schema.validateToolArgs({ type: 'object', required: ['a'], properties: { a: { type: 'string' } } }, {}) !== undefined)
  check('P2-12 入参类型不符被拒', schema.validateToolArgs({ type: 'object', properties: { a: { type: 'number' } } }, { a: 'x' }) !== undefined)
  check('P2-12 嵌套对象校验', schema.validateToolArgs(
    { type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } } },
    { a: {} },
  ) !== undefined)

  // ---------------------------------------------------------------- P2-5
  write('src/auth.ts', 'export function requireLogin(req) {\n  if (!req.session.user) return 401\n  return next()\n}\n')
  write('src/util.ts', 'export function add(a, b) { return a + b }\n')
  const indexed = await codeIndex.indexWorkspace(root)
  check('P2-5 索引建立', indexed.chunks > 0, JSON.stringify(indexed))
  const hits = codeIndex.searchWorkspace(root, '登录鉴权 requireLogin', 5)
  check('P2-5 语义检索命中', hits.indexed === true && hits.hits.length > 0 && hits.hits[0]?.path === 'src/auth.ts', JSON.stringify(hits.hits.map((hit) => hit.path)))
  const miss = codeIndex.searchWorkspace(root, '完全无关的查询词 zzzz', 5)
  check('P2-5 无关查询不命中', miss.hits.length === 0, JSON.stringify(miss.hits.length))

  // ---------------------------------------------------------------- P2-7
  const sessionId = 'verify-p2'
  const nb = notebooks.openNotebook(sessionId, 'node')
  const cell1 = notebooks.addCell(sessionId, 'const answer = 41 + 1')
  const cell2 = notebooks.addCell(sessionId, 'console.log("answer=" + answer)')
  check('P2-7 单元格新增', nb.cells.length === 2 && notebooks.listCells(sessionId).length === 2)
  const run1 = await notebooks.runCell(sessionId, cell1.id)
  check('P2-7 第一格执行成功', run1.cell.status === 'ok', JSON.stringify(run1.cell))
  const run2 = await notebooks.runCell(sessionId, cell2.id)
  check('P2-7 跨格变量延续', run2.cell.stdout.includes('answer=42'), JSON.stringify(run2.cell.stdout))
  notebooks.updateCell(sessionId, cell2.id, 'console.log("changed")')
  const run3 = await notebooks.runCell(sessionId, cell2.id)
  check('P2-7 修改后重新执行', run3.cell.stdout.includes('changed'), JSON.stringify(run3.cell.stdout))
  check('P2-7 删除单元格', notebooks.removeCell(sessionId, cell1.id) === true && notebooks.listCells(sessionId).length === 1)

  // ---------------------------------------------------------------- P2-4
  const bg = await registry.run('run_command', { command: `${process.execPath} -e "setTimeout(function(){}, 500)"`, background: true })
  check('P2-4 background 返回 job_id', bg.isError !== true && typeof bg.output?.job_id === 'string', JSON.stringify(bg.output))
} catch (error) {
  check('执行未抛异常', false, String(error))
} finally {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败可忽略 */
  }
}

let failed = 0
for (const item of results) {
  if (!item.ok) failed += 1
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail && !item.ok ? `  — ${item.detail}` : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed === 0 ? 0 : 1)