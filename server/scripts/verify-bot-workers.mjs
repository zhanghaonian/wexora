/**
 * bot worker（P3）后端验证。
 *
 * 覆盖：真实 git worktree / 分支、worker 会话 cwd、报告 / dispatch 链接 /
 * Home Chat 唤醒、停止 / 继续、非 git 回退、重启恢复、RPC。
 *
 * 用法：node server/scripts/verify-bot-workers.mjs
 * 跑之前先编译：npm run build:server
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 放在 home 仓库之外：本机 C:\Users\<user> 本身可能是 git 仓库，
// 放在 os.tmpdir() 下会被 git 认成 inside-work-tree。
const BASE_ROOT = process.platform === 'win32' ? 'D:/tmp' : os.tmpdir()
fs.mkdirSync(BASE_ROOT, { recursive: true })
const TMP_ROOT = fs.mkdtempSync(path.join(BASE_ROOT, 'wexora-bot-workers-verify-'))
const DATA_DIR = path.join(TMP_ROOT, 'data')
fs.mkdirSync(DATA_DIR, { recursive: true })
process.env.WEXORA_SERVER_DATA = DATA_DIR

const loadModule = (name) => import(pathToFileURL(path.join(SERVER_ROOT, 'dist', name)))

let passed = 0
const failures = []
const test = (name, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`PASS  ${name}`)
    })
    .catch((error) => {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      console.log(`FAIL  ${name}  — ${error instanceof Error ? error.message : String(error)}`)
    })

// 真实 git 仓库。
const repo = path.join(TMP_ROOT, 'repo')
fs.mkdirSync(repo, { recursive: true })
const git = (args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
git(['init'])
git(['config', 'user.email', 'verify@example.com'])
git(['config', 'user.name', 'Verify'])
fs.writeFileSync(path.join(repo, 'README.md'), '# verify\n', 'utf8')
git(['add', '.'])
git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'])

const nonGit = fs.mkdtempSync(path.join(BASE_ROOT, 'wexora-nongit-'))

const sessions = []
const wakes = []
const links = []
const cancelled = []
const running = new Set()
let workspace = repo

const { BotWorkerService } = await loadModule('services/botWorkers.js')
const { createBotWorktree, removeWorktree } = await loadModule('services/worktree.js')
const { registerBotWorkerMethods } = await loadModule('methods/botWorkers.js')
const { dispatch } = await loadModule('rpc/router.js')

const hooks = {
  workspacePath: () => workspace,
  homeDir: () => path.join(DATA_DIR, 'bots', 'scout'),
  createWorktree: (cwd, botFolder, ref) => createBotWorktree(cwd, botFolder, ref),
  removeWorktree: (cwd, dir) => removeWorktree(cwd, dir),
  createSession(input) {
    const sessionId = `worker-s-${sessions.length + 1}`
    sessions.push({ sessionId, ...input })
    return { sessionId }
  },
  async prompt(sessionId) {
    if (running.has(sessionId)) return
  },
  isRunning: (sessionId) => running.has(sessionId),
  finalText: () => 'worker report',
  cancel(sessionId) {
    cancelled.push(sessionId)
    running.delete(sessionId)
  },
  homeChat: () => 'home-bot-verify',
  wake(sessionId, text) {
    wakes.push({ sessionId, text })
  },
  linkItem(itemUid, kind, ref) {
    links.push({ itemUid, kind, ref })
  },
}

const workers = new BotWorkerService(hooks)
registerBotWorkerMethods({ workers })

const BOT = 'bot-verify'
const ITEM = 'item-verify'

const waitFor = async (workerId, status, timeout = 3_000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const worker = workers.get(workerId)
    if (worker.status === status) return worker
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return workers.get(workerId)
}

// ---------------------------------------------------------------- worktree

await test('start：git worktree + 分支 + worker 会话 cwd', async () => {
  const { worker } = workers.start({
    botId: BOT,
    itemUid: ITEM,
    prompt: '修一个 bug',
    title: 'Fix bug',
  })
  assert.equal(worker.isolated, true)
  assert.ok(worker.worktree !== undefined)
  assert.equal(fs.existsSync(worker.worktree), true)
  assert.match(worker.branch, /^bot\/bot-verify\/item-verify-worker-/)
  const session = sessions.find((item) => item.sessionId === worker.sessionId)
  assert.equal(session.cwd, worker.worktree)
  assert.equal(session.botChatKind, 'worker')
  assert.equal(session.botItemId, ITEM)
  const done = await waitFor(worker.id, 'done')
  assert.equal(done.status, 'done')
  assert.equal(done.report, 'worker report')
  assert.ok(links.some((link) => link.itemUid === ITEM && link.kind === 'dispatch' && link.ref === worker.sessionId))
  assert.ok(wakes.some((wake) => wake.sessionId === 'home-bot-verify' && wake.text.includes('worker finished')))
})

await test('非 git 工作区：回退共享目录并标记未隔离', async () => {
  workspace = nonGit
  const { worker } = workers.start({ botId: BOT, itemUid: 'item-2', prompt: '共享目录任务' })
  assert.equal(worker.isolated, false)
  assert.equal(worker.worktree, undefined)
  const session = sessions.find((item) => item.sessionId === worker.sessionId)
  assert.equal(session.cwd, nonGit)
  await waitFor(worker.id, 'done')
  workspace = repo
})

// ---------------------------------------------------------------- 停止 / 继续

await test('stop：取消会话并标 stopped', async () => {
  const { worker } = workers.start({ botId: BOT, itemUid: 'item-3', prompt: '长任务' })
  running.add(worker.sessionId)
  const stopped = workers.stop(worker.id).worker
  assert.equal(stopped.status, 'stopped')
  assert.ok(cancelled.includes(worker.sessionId))
})

await test('resume：interrupted → running', async () => {
  const { worker } = workers.start({ botId: BOT, itemUid: 'item-4', prompt: '继续任务' })
  worker.status = 'interrupted'
  const resumed = workers.resume(worker.id, '继续').worker
  assert.equal(resumed.status, 'running')
  const done = await waitFor(worker.id, 'done')
  assert.equal(done.status, 'done')
})

// ---------------------------------------------------------------- 持久化 / RPC

await test('重启：workers 恢复，running 标 interrupted', () => {
  const { worker } = workers.start({ botId: BOT, itemUid: 'item-5', prompt: '持久化' })
  running.add(worker.sessionId)
  const reloaded = new BotWorkerService(hooks)
  const restored = reloaded.get(worker.id)
  assert.equal(restored.status, 'interrupted')
})

await test('linkPr / cleanup：PR 链接挂 item，worktree 可清理', async () => {
  const { worker } = workers.start({ botId: BOT, itemUid: 'item-pr', prompt: 'PR 任务' })
  assert.ok(worker.worktree !== undefined)
  const dir = worker.worktree
  const linked = workers.linkPr(worker.id, 'https://example.com/pr/9').worker
  assert.equal(linked.prUrl, 'https://example.com/pr/9')
  assert.ok(
    links.some((link) => link.itemUid === 'item-pr' && link.kind === 'pr' && link.ref === 'https://example.com/pr/9'),
    '应写 pr 链接',
  )
  const cleaned = workers.cleanup(worker.id)
  assert.equal(cleaned.removed, true)
  assert.equal(cleaned.worker.worktree, undefined)
  assert.equal(fs.existsSync(dir), false, 'worktree 目录应被删除')
  // 没有 worktree 的 worker 清理返回 removed=false，不抛错。
  const shared = workers.start({ botId: BOT, itemUid: 'item-pr-2', prompt: '共享', worktree: false }).worker
  assert.equal(workers.cleanup(shared.id).removed, false)
})

await test('RPC：bot.worker.* 注册与返回形状', async () => {
  const list = await dispatch('bot.worker.list', { botId: BOT })
  assert.equal(list.ok, true)
  assert.ok(Array.isArray(list.value.workers))

  const started = await dispatch('bot.worker.start', {
    botId: BOT,
    itemUid: 'item-rpc',
    prompt: 'RPC worker',
    worktree: false,
  })
  assert.equal(started.ok, true)
  const id = started.value.worker.id

  const stopped = await dispatch('bot.worker.stop', { workerId: id })
  assert.equal(stopped.ok, true)

  const linked = await dispatch('bot.worker.linkPr', { workerId: id, url: 'https://example.com/pr/1' })
  assert.equal(linked.ok, true)
  assert.equal(linked.value.worker.prUrl, 'https://example.com/pr/1')

  const cleaned = await dispatch('bot.worker.cleanup', { workerId: id })
  assert.equal(cleaned.ok, true)
  assert.equal(typeof cleaned.value.removed, 'boolean')

  const missing = await dispatch('bot.worker.stop', { workerId: 'nope' })
  assert.equal(missing.ok, false)
})

// ---------------------------------------------------------------- B-6 P1 增补

await test('B-6：无 itemUid 的 worker 也隔离（adhoc ref）', async () => {
  const before = sessions.length
  const { worker } = workers.start({ botId: BOT, prompt: '无 item 的临时 worker' })
  assert.equal(worker.isolated, true)
  assert.ok(typeof worker.worktree === 'string' && worker.worktree.includes('adhoc-'), `worktree=${worker.worktree}`)
  assert.ok(sessions[before].cwd === worker.worktree, 'worker 会话 cwd 应在隔离 worktree 里')
  workers.stop(worker.id)
  if (worker.worktree !== undefined) removeWorktree(repo, worker.worktree)
})

await test('B-6：同 ref 二次创建且有未提交改动时不删旧目录、返回新路径', async () => {
  const first = createBotWorktree(repo, 'folder-dirty', 'same-ref')
  assert.ok(first !== undefined)
  fs.writeFileSync(path.join(first.path, 'uncommitted.txt'), 'do not lose me\n', 'utf8')
  const second = createBotWorktree(repo, 'folder-dirty', 'same-ref')
  assert.ok(second !== undefined)
  assert.notEqual(second.path, first.path, '脏 worktree 冲突时必须换目录')
  assert.equal(fs.existsSync(path.join(first.path, 'uncommitted.txt')), true, '旧目录及未提交文件必须保留')
  assert.equal(fs.readFileSync(path.join(first.path, 'uncommitted.txt'), 'utf8'), 'do not lose me\n')
  assert.ok(fs.existsSync(path.join(second.path, 'README.md')), '新 worktree 正常可用')
  removeWorktree(repo, first.path)
  removeWorktree(repo, second.path)
})

await test('B-6：waitFor 超时主动调用 cancel 再置 error', async () => {
  const cancelledIds = []
  const hangingHooks = {
    ...hooks,
    createWorktree: () => undefined,
    async prompt() {
      // 永不主动结束
    },
    isRunning: () => true,
    cancel(sessionId) {
      cancelledIds.push(sessionId)
      hangingHooks.__running = false
    },
    __running: true,
  }
  // 让 isRunning 在 cancel 后返回 false，验证取消确实发生
  hangingHooks.isRunning = () => hangingHooks.__running
  const timeoutService = new BotWorkerService(hangingHooks, { waitTimeoutMs: 180 })
  const { worker } = timeoutService.start({ botId: BOT, prompt: 'hang forever', worktree: false })
  const deadline = Date.now() + 3_000
  while (worker.status === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.equal(worker.status, 'error')
  assert.ok(cancelledIds.includes(worker.sessionId), '超时后必须调用 hooks.cancel')
  assert.ok((worker.error ?? '').includes('timed out'))
})

// ---------------------------------------------------------------- 汇总

console.log(`\n${passed} passed, ${failures.length} failed`)
for (const failure of failures) console.error(`  - ${failure}`)
// 显式退出：worker 轮询定时器会保持事件循环，不退出会让脚本在汇总后仍挂住。
process.exit(failures.length > 0 ? 1 : 0)
