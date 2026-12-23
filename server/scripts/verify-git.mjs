/**
 * Git 安全网验证（P0-3）。
 *
 * 用法：
 *   node server/scripts/verify-git.mjs
 *
 * 在临时目录里建一个真 git 仓库，覆盖：
 *   1. status / diff / log 的只读路径；
 *   2. checkpoint → restore 的回滚路径；
 *   3. commit 的写入路径；
 *   4. worktree 合并（含冲突回滚）。
 *
 * 实现说明：git.ts / worktree.ts 是 TypeScript，这里用仓库自带的 esbuild
 * 在内存里打包（与 verify-tools.mjs 同一套做法），数据目录指向临时目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_ROOT = path.resolve(HERE, '..')
const REPO_ROOT = path.resolve(SERVER_ROOT, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-git-verify-'))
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
    stdin: { contents: entry, resolveDir, loader: 'ts', sourcefile: 'verify-git-entry.ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['node:*'],
    target: 'node20',
    logLevel: 'silent',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(SERVER_ROOT, 'src', 'index.ts')).href) },
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const git = await loadTs("export * from './git.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))
const worktree = await loadTs("export * from './worktree.ts';\n", path.join(SERVER_ROOT, 'src', 'services'))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail })
}

const repo = path.join(tmp, 'repo')
fs.mkdirSync(repo, { recursive: true })

function raw(args, cwd = repo) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true })
}

function write(file, content) {
  fs.writeFileSync(path.join(repo, file), content, 'utf8')
}

try {
  raw(['init', '-q'])
  raw(['config', 'user.email', 'verify@wexora.local'])
  raw(['config', 'user.name', 'Wexora Verify'])
  write('a.txt', 'one\ntwo\nthree\n')
  raw(['add', '-A'])
  raw(['commit', '-q', '-m', 'initial'])

  // ---- 1. 只读路径 ----
  check('非仓库目录返回 false', (await git.isGitRepo(path.join(tmp, 'not-a-repo'))) === false)
  check('仓库目录返回 true', (await git.isGitRepo(repo)) === true)

  const clean = await git.status(repo)
  check('干净工作区 dirty=false', clean.dirty === false, JSON.stringify(clean))
  check('能读到分支名', typeof clean.branch === 'string' && clean.branch.length > 0, String(clean.branch))

  write('a.txt', 'one\nTWO\nthree\n')
  write('b.txt', 'new file\n')
  const dirty = await git.status(repo)
  check('改动后 dirty=true', dirty.dirty === true)
  check('改动文件被列出', dirty.entries.some((entry) => entry.path === 'a.txt'))
  check('未跟踪文件被列出', dirty.entries.some((entry) => entry.path === 'b.txt' && entry.code === '??'))

  const diffText = await git.diff({ cwd: repo, paths: ['a.txt'] })
  check('diff 包含改动行', diffText.includes('-two') && diffText.includes('+TWO'), diffText.slice(0, 120))
  check('diff 限定路径生效', !diffText.includes('b.txt'))

  const logEntries = await git.log(repo, 5)
  check('log 返回初始提交', logEntries.length === 1 && logEntries[0].subject === 'initial', JSON.stringify(logEntries))

  // ---- 2. checkpoint → restore ----
  const cp = await git.checkpoint(repo, 'before-restore')
  check('checkpoint 返回 ref', cp.ref === 'refs/wexora/checkpoints/before-restore', cp.ref)
  const cps = await git.listCheckpoints(repo)
  check('checkpoint 可列出', cps.some((item) => item.ref === cp.ref))

  write('a.txt', 'broken\n')
  await git.restore(repo, ['a.txt'])
  // Windows 上 core.autocrlf 会把 LF 写成 CRLF，比较前先归一。
  const readText = (file) => fs.readFileSync(path.join(repo, file), 'utf8').replace(/\r\n/g, '\n')
  // 快照指向初始提交，restore 回到的是提交内容，而不是工作区里未提交的改动。
  check('restore 恢复文件内容', readText('a.txt') === 'one\ntwo\nthree\n', JSON.stringify(readText('a.txt')))
  // 指定 ref 的 restore 同样生效。
  write('a.txt', 'broken again\n')
  await git.restore(repo, ['a.txt'], cp.ref)
  check('restore 支持指定 ref', readText('a.txt') === 'one\ntwo\nthree\n', JSON.stringify(readText('a.txt')))

  // ---- 3. commit ----
  const committed = await git.commit(repo, 'fix: restore a.txt')
  check('commit 返回短哈希', /^[0-9a-f]{7,}$/.test(committed.hash), committed.hash)
  check('commit 摘要正确', committed.summary === 'fix: restore a.txt', committed.summary)
  const afterCommit = await git.status(repo)
  check('提交后 a.txt 干净', !afterCommit.entries.some((entry) => entry.path === 'a.txt'))

  // ---- 4. worktree 合并 ----
  const wtDir = path.join(tmp, 'wt-1')
  raw(['worktree', 'add', '--detach', wtDir, 'HEAD'])
  fs.writeFileSync(path.join(wtDir, 'a.txt'), 'one\nTWO\nthree\nfour\n', 'utf8')
  const merged = worktree.mergeWorktree(repo, wtDir)
  check('worktree 合并成功', merged.ok === true && merged.merged === true, JSON.stringify(merged))
  check('合并后主工作区有改动', fs.readFileSync(path.join(repo, 'a.txt'), 'utf8').includes('four'))

  // 冲突：主工作区与 worktree 改同一行。
  const wtDir2 = path.join(tmp, 'wt-2')
  raw(['worktree', 'add', '--detach', wtDir2, 'HEAD'])
  fs.writeFileSync(path.join(wtDir2, 'a.txt'), 'CONFLICT\n', 'utf8')
  write('a.txt', 'MAIN\n')
  raw(['add', '-A'])
  raw(['commit', '-q', '-m', 'main change'])
  const conflicted = worktree.mergeWorktree(repo, wtDir2)
  check('冲突时合并失败', conflicted.ok === false && conflicted.merged === false, JSON.stringify(conflicted))
  check('冲突文件被列出', Array.isArray(conflicted.conflicts) && conflicted.conflicts.includes('a.txt'), JSON.stringify(conflicted.conflicts))
  // 冲突后仓库不应停在 MERGING 状态。
  check('冲突后仓库已回滚', !fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')))

  // ---- 5. 非仓库 / 不存在目录的失败路径 ----
  const notRepo = worktree.mergeWorktree(path.join(tmp, 'not-a-repo'), wtDir)
  check('非仓库合并返回失败', notRepo.ok === false && notRepo.merged === false)
  const missing = worktree.mergeWorktree(repo, path.join(tmp, 'missing'))
  check('不存在的 worktree 返回失败', missing.ok === false && missing.merged === false)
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