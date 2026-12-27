/**
 * Git 安全网（P0-3）。
 *
 * 之前 agent 改坏了代码只能靠编辑器撤销或备份还原：没有 git 工具，
 * `worktree` 也只用于子代理隔离且不能合并。这里补上最小可用的一套：
 *
 *   - 只读：`status` / `diff` / `log`（不审批，随时可查）；
 *   - 写入：`commit` / `restore`（需审批，且 restore 只能恢复工作区内的路径）；
 *   - 快照：`checkpoint` / `restoreCheckpoint`（回合前打标签，失败可回滚）。
 *
 * 实现约束：
 *   1. 一律 `execFile` + 参数数组，不拼 shell 字符串（避免命令注入）；
 *   2. 所有路径在调用前由 registry 解析到工作区内，这里只做二次校验；
 *   3. 非 git 仓库返回结构化错误（`NOT_A_GIT_REPO`），不抛飞；
 *   4. 超时 / 大输出有上限，避免 `git log` 把内存吃光。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildToolEnv } from './toolEnv.js'

export interface GitRunOptions {
  cwd: string
  timeoutMs?: number
  maxBuffer?: number
  /** 允许在仓库外执行（`init` 之类）；默认要求是仓库。 */
  allowOutsideRepo?: boolean
  /** 追加/覆盖到子进程的环境变量（如临时索引 GIT_INDEX_FILE）。 */
  env?: Record<string, string>
}

export interface GitRunResult {
  code: number
  stdout: string
  stderr: string
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024

/**
 * Windows 上 `git rev-parse --show-toplevel` 可能返回 8.3 短路径
 * （`C:/Users/RUNNER~1/...`），而 `os.tmpdir()` 给的是长路径；两者直接
 * `path.relative` 会得到一串 `..`，git 会报「outside repository」。
 * 统一先解析成真实长路径再比较。
 */
function canonicalPath(value: string): string {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return path.resolve(value)
  }
}

/** 执行一条 git 命令（参数数组，不经 shell）。 */
export function runGit(args: string[], options: GitRunOptions): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
        windowsHide: true,
        env: options.env === undefined ? buildToolEnv() : { ...buildToolEnv(), ...options.env },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const code = typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code ?? 1) : 1
          // git 用退出码表达「有差异」（diff --exit-code），不算失败。
          if (code === 1 && args[0] === 'diff') {
            resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
            return
          }
          reject(new GitError(code, (stderr ?? '').trim() || error.message))
          return
        }
        resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
      },
    )
  })
}

/** git 命令失败：带退出码与可读信息。 */
export class GitError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message)
    this.name = 'GitError'
  }
}

/** 目录是否是 git 仓库（含子目录）。 */
export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const result = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd })
    return result.stdout.trim() === 'true'
  } catch {
    return false
  }
}

/** 仓库根（用于把相对路径归一到仓库内）。 */
export async function repoRoot(cwd: string): Promise<string | undefined> {
  try {
    const result = await runGit(['rev-parse', '--show-toplevel'], { cwd })
    const root = result.stdout.trim()
    return root.length > 0 ? root : undefined
  } catch {
    return undefined
  }
}

export interface GitStatusEntry {
  /** 状态码（`M` / `A` / `D` / `??` …）。 */
  code: string
  /** 工作区相对路径。 */
  path: string
  /** 重命名时的原路径。 */
  origPath?: string
  /** 是否已暂存。 */
  staged: boolean
}

export interface GitStatus {
  branch: string | undefined
  ahead: number
  behind: number
  dirty: boolean
  entries: GitStatusEntry[]
}

/** 工作区状态（含未跟踪文件）。 */
export async function status(cwd: string): Promise<GitStatus> {
  const [branchInfo, entriesRaw] = await Promise.all([
    runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd }).catch(() => undefined),
    runGit(['status', '--porcelain=v1', '--untracked-files=normal'], { cwd }),
  ])
  let branch: string | undefined
  let ahead = 0
  let behind = 0
  if (branchInfo !== undefined) {
    // `git rev-parse --abbrev-ref @{u}` 输出上游分支名；没有上游时失败。
    branch = branchInfo.stdout.trim() || undefined
    try {
      const counts = await runGit(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { cwd })
      const [left, right] = counts.stdout.trim().split(/\s+/).map((value) => Number(value))
      ahead = Number.isFinite(left) ? left : 0
      behind = Number.isFinite(right) ? right : 0
    } catch {
      /* 没有上游：忽略 */
    }
  }
  if (branch === undefined) {
    try {
      const current = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
      branch = current.stdout.trim() || undefined
    } catch {
      branch = undefined
    }
  }
  const entries: GitStatusEntry[] = []
  for (const line of entriesRaw.stdout.split('\n')) {
    if (line.trim().length < 3) continue
    const code = line.slice(0, 2)
    const rest = line.slice(3)
    const rename = rest.split(' -> ')
    const entryPath = rename.length === 2 ? rename[1] : rest
    entries.push({
      code,
      path: entryPath ?? rest,
      ...(rename.length === 2 ? { origPath: rename[0] } : {}),
      staged: code[0] !== ' ' && code[0] !== '?',
    })
  }
  return { branch, ahead, behind, dirty: entries.length > 0, entries }
}

export interface GitDiffOptions {
  cwd: string
  /** 已暂存的差异（默认工作区 vs 暂存区）。 */
  staged?: boolean
  /** 限定路径（相对仓库根）。 */
  paths?: string[]
  /** 与某个 ref 比较。 */
  ref?: string
  /** 上下文行数。 */
  context?: number
}

/** 差异文本（unified diff）。 */
export async function diff(options: GitDiffOptions): Promise<string> {
  const args = ['diff', '--no-color', '--no-ext-diff']
  if (options.staged === true) args.push('--cached')
  if (options.ref !== undefined) args.push(options.ref)
  if (options.context !== undefined) args.push(`-U${options.context}`)
  if (options.paths !== undefined && options.paths.length > 0) {
    args.push('--')
    args.push(...options.paths)
  }
  const result = await runGit(args, { cwd: options.cwd, maxBuffer: 32 * 1024 * 1024 })
  return result.stdout
}

export interface GitLogEntry {
  hash: string
  shortHash: string
  author: string
  time: number
  subject: string
}

/** 提交历史。 */
export async function log(cwd: string, limit = 20): Promise<GitLogEntry[]> {
  const safeLimit = Math.max(1, Math.min(500, limit))
  const result = await runGit(
    ['log', `-${safeLimit}`, '--pretty=format:%H%x00%h%x00%an%x00%ct%x00%s%x00%x01'],
    { cwd },
  )
  const entries: GitLogEntry[] = []
  for (const chunk of result.stdout.split('\u0001')) {
    const trimmed = chunk.trim()
    if (trimmed.length === 0) continue
    const [hash, shortHash, author, time, subject] = trimmed.split('\u0000')
    if (hash === undefined || shortHash === undefined) continue
    entries.push({
      hash,
      shortHash,
      author: author ?? '',
      time: Number(time ?? 0) * 1000,
      subject: subject ?? '',
    })
  }
  return entries
}

/** 暂存并提交；`paths` 为空表示 `git add -A`。 */
export async function commit(
  cwd: string,
  message: string,
  paths?: string[],
): Promise<{ hash: string; summary: string }> {
  if (message.trim().length === 0) throw new GitError(1, 'commit message 不能为空')
  if (paths !== undefined && paths.length > 0) {
    await runGit(['add', '--', ...paths], { cwd })
  } else {
    await runGit(['add', '-A'], { cwd })
  }
  await runGit(['commit', '-m', message], { cwd })
  const head = await runGit(['rev-parse', '--short', 'HEAD'], { cwd })
  const summary = await runGit(['log', '-1', '--pretty=format:%s'], { cwd })
  return { hash: head.stdout.trim(), summary: summary.stdout.trim() }
}

/**
 * 恢复工作区文件到某个 ref（默认 HEAD）。
 *
 * 默认只恢复**已跟踪**的文件；`cleanUntracked` 为 true 时同时删除这些路径下
 * 的未跟踪文件（`git clean -fd`），让「回到回合前」真正干净。这是破坏性操作，
 * 工具层要求审批。
 */
export async function restore(
  cwd: string,
  paths: string[],
  ref = 'HEAD',
  options: { cleanUntracked?: boolean } = {},
): Promise<{ restored: string[]; cleaned: string[] }> {
  if (paths.length === 0) throw new GitError(1, 'paths 不能为空')
  await runGit(['restore', '--source', ref, '--', ...paths], { cwd })
  let cleaned: string[] = []
  if (options.cleanUntracked === true) {
    const result = await runGit(['clean', '-fd', '--', ...paths], { cwd })
    cleaned = result.stdout
      .split('\n')
      .map((line) => line.replace(/^Removing\s+/, '').trim())
      .filter((line) => line.length > 0)
  }
  return { restored: paths, cleaned }
}

/**
 * 回合快照：在专用 ref 上打一个标签，指向当前 HEAD。
 *
 * 不改工作区、不产生提交——只是记住「这个时刻的 HEAD 是什么」。
 * 失败回滚时用 `restore` 把工作区恢复到该 ref。
 */
export async function checkpoint(cwd: string, label: string): Promise<{ ref: string; hash: string }> {
  const head = await runGit(['rev-parse', 'HEAD'], { cwd })
  const hash = head.stdout.trim()
  const ref = `refs/wexora/checkpoints/${label}`
  await runGit(['update-ref', ref, hash], { cwd })
  return { ref, hash }
}

/** 列出快照。 */
export async function listCheckpoints(cwd: string): Promise<Array<{ ref: string; hash: string; time: number }>> {
  const result = await runGit(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(creatordate:unix)', 'refs/wexora/checkpoints'], { cwd })
  const out: Array<{ ref: string; hash: string; time: number }> = []
  for (const line of result.stdout.split('\n')) {
    const [ref, hash, time] = line.split('\u0000')
    if (ref === undefined || hash === undefined) continue
    out.push({ ref, hash, time: Number(time ?? 0) * 1000 })
  }
  return out.sort((a, b) => b.time - a.time)
}

/** 判断路径是否落在仓库内（二次校验，registry 已解析过一次）。 */
export function assertWithinRepo(repo: string, target: string): void {
  const base = path.resolve(repo)
  const resolved = path.resolve(target)
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
    throw new GitError(1, `路径不在仓库内：${target}`)
  }
}

/** 仓库是否为空（没有提交）。 */
export async function hasCommits(cwd: string): Promise<boolean> {
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], { cwd })
    return true
  } catch {
    return false
  }
}

/** 目录存在且可读（给工具层做前置校验）。 */
export function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}
/* ------------------------------------------------------------------ *
 * 工作区快照（A1）：捕获含未提交改动与未跟踪文件的真实工作区树。
 *
 * 全程使用临时 GIT_INDEX_FILE，绝不读写仓库真实 `.git/index`，也不移动 HEAD；
 * 快照存成独立 commit 并挂在 `refs/wexora/checkpoints/<label>` 下，按回合保留多 ref。
 * 恢复只按「快照树 vs 当前工作区树」的差集操作指定文件，不整仓覆盖。
 * ------------------------------------------------------------------ */

function toPosix(p: string): string {
  return p.split(path.sep).join('/')
}

function assertLabel(label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9/_-]{0,140}$/.test(label) || label.includes('..') || label.includes('//') || label.endsWith('/')) {
    throw new GitError(1, `非法快照标签：${label}`)
  }
}

async function withTempIndex<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const indexFile = path.join(os.tmpdir(), `wexora-git-index-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: indexFile }
  try {
    return await fn(env)
  } finally {
    for (const file of [indexFile, `${indexFile}.lock`]) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* 忽略清理失败 */
      }
    }
  }
}

/** 用临时索引把 cwd 子树（含未跟踪文件，遵守 .gitignore）写成 git tree 对象。 */
async function writeWorktreeTree(cwd: string): Promise<string> {
  return withTempIndex(async (env) => {
    try {
      await runGit(['read-tree', 'HEAD'], { cwd, env })
    } catch {
      await runGit(['read-tree', '--empty'], { cwd, env })
    }
    await runGit(['add', '-A', '--', '.'], { cwd, env, timeoutMs: 60_000 })
    const out = await runGit(['write-tree'], { cwd, env })
    return out.stdout.trim()
  })
}

export interface WorktreeSnapshotResult {
  available: boolean
  reason?: string
  ref?: string
  commit?: string
  tree?: string
}

/** 打一份工作区快照并挂到 `refs/wexora/checkpoints/<label>`（不改动 HEAD 与索引）。 */
export async function snapshotWorktree(cwd: string, label: string): Promise<WorktreeSnapshotResult> {
  assertLabel(label)
  if (!(await isGitRepo(cwd))) return { available: false, reason: 'NOT_A_GIT_REPO' }
  const tree = await writeWorktreeTree(cwd)
  const ref = `refs/wexora/checkpoints/${label}`
  const parent = (await hasCommits(cwd)) ? ['-p', 'HEAD'] : []
  const commitOut = await runGit(
    ['-c', 'user.name=Wexora Checkpoint', '-c', 'user.email=checkpoint@wexora.local', 'commit-tree', tree, ...parent, '-m', `wexora snapshot ${label}`],
    { cwd },
  )
  const commit = commitOut.stdout.trim()
  await runGit(['update-ref', ref, commit], { cwd })
  return { available: true, ref, commit, tree }
}

export interface SnapshotChangeEntry {
  /** 相对会话 cwd 的路径（正斜杠）。 */
  path: string
  /** 相对于 baseTree：在 headTree 中新增 / 修改 / 删除。 */
  status: 'added' | 'modified' | 'deleted'
}

/** 比较两棵树在 cwd 子目录范围内的文件差异（关闭 rename 检测，统一成 A/M/D）。 */
export async function diffTrees(cwd: string, baseTree: string, headTree: string): Promise<SnapshotChangeEntry[]> {
  if (baseTree === headTree) return []
  const out = await runGit(['diff', '--name-status', '-z', '--no-renames', '--relative', baseTree, headTree, '--', '.'], {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
  })
  const tokens = out.stdout.split('\0').filter((t) => t.length > 0)
  const entries: SnapshotChangeEntry[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const code = tokens[i]!
    const filePath = tokens[i + 1]!
    if (filePath === '.git' || filePath.startsWith('.git/')) continue
    const status: SnapshotChangeEntry['status'] =
      code.startsWith('A') ? 'added' : code.startsWith('D') ? 'deleted' : 'modified'
    entries.push({ path: filePath, status })
  }
  return entries
}

/** 读取某棵树里的文件文本（按会话 cwd 相对路径解析；二进制或不存在返回 null）。 */
export async function readTreeFile(cwd: string, treeOrCommit: string, relPath: string): Promise<string | null> {
  const root = canonicalPath((await repoRoot(cwd)) ?? cwd)
  const abs = path.resolve(canonicalPath(cwd), relPath)
  const relRepo = path.relative(root, abs)
  if (relRepo.length === 0 || relRepo.startsWith('..') || path.isAbsolute(relRepo)) return null
  try {
    const out = await runGit(['show', `${treeOrCommit}:${toPosix(relRepo)}`], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
    if (out.stdout.slice(0, 8000).includes('\0')) return null
    return out.stdout
  } catch {
    return null
  }
}

/** 列出某会话前缀下的回合快照（`s-<sid>/t<turn>`），按回合号升序。 */
export async function listTurnSnapshots(cwd: string, prefix: string): Promise<Array<{ turn: number; ref: string; commit: string }>> {
  assertLabel(prefix)
  try {
    const out = await runGit(['for-each-ref', '--format=%(refname)%00%(objectname)', `refs/wexora/checkpoints/${prefix}`], { cwd })
    const items: Array<{ turn: number; ref: string; commit: string }> = []
    for (const line of out.stdout.split('\n')) {
      const [ref, commit] = line.split('\u0000')
      if (ref === undefined || commit === undefined) continue
      const m = /\/t(\d+)$/.exec(ref)
      if (m === null) continue
      items.push({ turn: Number(m[1]), ref, commit })
    }
    return items.sort((a, b) => a.turn - b.turn)
  } catch {
    return []
  }
}

/** 当前工作区（cwd 子树）的临时 tree hash（不写 ref、不碰真实 index）。 */
export async function currentWorktreeTree(cwd: string): Promise<string | null> {
  if (!(await isGitRepo(cwd))) return null
  return writeWorktreeTree(cwd)
}

export interface RestoreSnapshotResult {
  restored: string[]
  deleted: string[]
}

/**
 * 把 cwd 子树恢复到快照状态（只处理差集）：
 *   - 快照里有、现在被改了或删了的文件 → 从快照恢复；
 *   - 快照后新出现（快照里没有）的文件 → 删除文件本身，目录只在已空时非递归清理。
 */
export async function restoreWorktreeSnapshot(
  cwd: string,
  snapshotCommit: string,
  snapshotTree: string,
): Promise<RestoreSnapshotResult> {
  const root = canonicalPath((await repoRoot(cwd)) ?? cwd)
  const curTree = await writeWorktreeTree(cwd)
  const changes = await diffTrees(cwd, snapshotTree, curTree)
  const cwdAbs = canonicalPath(cwd)

  const assertInsideCwd = (rel: string): string => {
    const abs = path.resolve(cwdAbs, rel)
    if (abs === cwdAbs || !abs.startsWith(`${cwdAbs}${path.sep}`)) {
      throw new GitError(1, `快照包含越界路径，已中止：${rel}`)
    }
    return abs
  }

  // 先把快照里存在的文件恢复到工作区（分批避免 Windows 命令行长度上限）。
  const toRestore = changes
    .filter((c) => c.status === 'modified' || c.status === 'deleted')
    .map((c) => {
      const abs = assertInsideCwd(c.path)
      return { rel: c.path, repoRel: toPosix(path.relative(root, abs)) }
    })
  const restored: string[] = []
  for (let i = 0; i < toRestore.length; i += 80) {
    const batch = toRestore.slice(i, i + 80)
    await runGit(
      ['restore', '--source', snapshotCommit, '--worktree', '--', ...batch.map((b) => b.repoRel)],
      { cwd: root },
    )
    restored.push(...batch.map((b) => b.rel))
  }

  // 再删除快照之后新产生的文件（按路径深度倒序，先子后父）。
  const toDelete = changes.filter((c) => c.status === 'added').map((c) => ({ rel: c.path, abs: assertInsideCwd(c.path) }))
  toDelete.sort((a, b) => b.abs.length - a.abs.length)
  const deleted: string[] = []
  for (const item of toDelete) {
    try {
      const st = fs.lstatSync(item.abs)
      if (st.isDirectory() && !st.isSymbolicLink()) {
        fs.rmdirSync(item.abs)
      } else {
        fs.rmSync(item.abs, { force: true })
      }
      deleted.push(item.rel)
    } catch {
      /* 非空目录或已被外部移动：跳过，不强制递归删除 */
    }
  }

  return { restored, deleted }
}
