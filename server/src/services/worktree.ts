/**
 * Git worktree 隔离（P4-03）。
 *
 * 子智能体需要独立文件系统时，用 `git worktree add --detach` 从父工作区
 * 拉一份临时工作树；任务结束后保留，供用户审阅 / 合并。非 git 工作区
 * 返回 undefined，调用方回退到共享目录。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { dataDir } from '../store/paths.js'

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function isGitWorktree(cwd: string): boolean {
  try {
    return git(cwd, ['rev-parse', '--is-inside-work-tree']).trim() === 'true'
  } catch {
    return false
  }
}

/** 创建 worktree；失败返回 undefined。 */
export function createWorktree(cwd: string, childId: string): string | undefined {
  if (!isGitWorktree(cwd)) return undefined
  const dir = path.join(dataDir(), 'subagent-worktrees', childId)
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
    git(cwd, ['worktree', 'add', '--detach', dir, 'HEAD'])
    return dir
  } catch (error) {
    console.warn('[wexora-server] 创建 git worktree 失败：', error)
    return undefined
  }
}

/** 清理 worktree；失败静默。 */
export function removeWorktree(cwd: string, dir: string): void {
  try {
    git(cwd, ['worktree', 'remove', '--force', dir])
  } catch {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

/**
 * bot worker worktree（P3）：独立分支 + 独立目录。
 *
 * 分支：`bot/<folder>/<ref>`；目录：`<dataDir>/bots/<folder>/worktrees/<ref>`。
 * 非 git 工作区返回 undefined，调用方回退共享目录并在 item 上标注「未隔离」。
 */
export function createBotWorktree(
  cwd: string,
  botFolder: string,
  ref: string,
): { path: string; branch: string } | undefined {
  if (!isGitWorktree(cwd)) return undefined
  const folder = botFolder.replace(/[^a-z0-9-]/gi, '-')
  const safeRef = ref.replace(/[^a-zA-Z0-9_-]/g, '-')
  let targetRef = safeRef
  let branch = `bot/${folder}/${targetRef}`
  let dir = path.join(dataDir(), 'bots', folder, 'worktrees', targetRef)
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    // B-6：目录已存在时绝不盲目 rmSync。只要里面有未提交改动（或 git status 读不出来），
    // 就换一个新目录名 + 新分支名并告警，旧目录原样保留供人工找回。
    if (fs.existsSync(dir)) {
      let dirty = true
      try {
        dirty = git(dir, ['status', '--porcelain']).trim().length > 0
      } catch {
        dirty = true
      }
      if (dirty || fs.readdirSync(dir).length > 0) {
        if (dirty) {
          console.warn(`[wexora-server] worktree ${dir} 有未提交改动，改用新目录而不删除（ref=${targetRef}）`)
        }
        let attempt = 0
        do {
          attempt += 1
          targetRef = `${safeRef}-${Date.now().toString(36)}-${attempt}`
          branch = `bot/${folder}/${targetRef}`
          dir = path.join(dataDir(), 'bots', folder, 'worktrees', targetRef)
        } while (fs.existsSync(dir))
        git(cwd, ['worktree', 'add', '-b', branch, dir, 'HEAD'])
        return { path: dir, branch }
      }
      // 已存在但完全干净的残留目录：清掉后用 -B 重建。
      fs.rmSync(dir, { recursive: true, force: true })
    }
    git(cwd, ['worktree', 'add', '-B', branch, dir, 'HEAD'])
    return { path: dir, branch }
  } catch (error) {
    console.warn('[wexora-server] 创建 bot worktree 失败：', error)
    return undefined
  }
}

// ------------------------------------------------------------ 合并（P0-3）

export interface MergeWorktreeResult {
  ok: boolean
  /** worktree 里产生的提交（有未提交改动时）。 */
  commit?: string
  /** 是否真的合并进了主工作区。 */
  merged: boolean
  /** 冲突文件列表（合并失败时）。 */
  conflicts?: string[]
  /** 失败原因。 */
  reason?: string
}

/**
 * 把 worktree 的改动合并回主工作区（P0-3）。
 *
 * 流程：worktree 里有未提交改动就先提交 → 主工作区 `git merge --no-ff`。
 * 冲突时不把仓库留在半合并状态：先收集冲突文件，再 `merge --abort`，
 * 让用户看到「哪些文件冲突」而不是面对一个卡住的仓库。
 */
export function mergeWorktree(cwd: string, worktreeDir: string): MergeWorktreeResult {
  if (!isGitWorktree(cwd)) return { ok: false, merged: false, reason: '主工作区不是 git 仓库' }
  if (!fs.existsSync(worktreeDir)) return { ok: false, merged: false, reason: `worktree 不存在：${worktreeDir}` }
  if (!isGitWorktree(worktreeDir)) return { ok: false, merged: false, reason: '目标目录不是 git worktree' }

  let commit: string | undefined
  try {
    const dirty = git(worktreeDir, ['status', '--porcelain']).trim().length > 0
    if (dirty) {
      git(worktreeDir, ['add', '-A'])
      git(worktreeDir, ['commit', '-m', `wexora: worktree ${path.basename(worktreeDir)}`])
    }
    commit = git(worktreeDir, ['rev-parse', 'HEAD']).trim()
  } catch (error) {
    return { ok: false, merged: false, reason: `worktree 提交失败：${messageOf(error)}` }
  }
  if (commit === undefined || commit.length === 0) {
    return { ok: false, merged: false, reason: 'worktree 没有可合并的提交' }
  }

  try {
    git(cwd, ['merge', '--no-ff', '--no-edit', commit])
    return { ok: true, merged: true, ...(commit === undefined ? {} : { commit }) }
  } catch (error) {
    // 收集冲突文件后回滚，避免把主仓库留在 MERGING 状态。
    let conflicts: string[] = []
    try {
      conflicts = git(cwd, ['diff', '--name-only', '--diff-filter=U'])
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    } catch {
      /* 冲突列表拿不到就留空 */
    }
    try {
      git(cwd, ['merge', '--abort'])
    } catch {
      /* 已经不在合并状态 */
    }
    return {
      ok: false,
      merged: false,
      ...(commit === undefined ? {} : { commit }),
      ...(conflicts.length === 0 ? {} : { conflicts }),
      reason: messageOf(error),
    }
  }
}

/** worktree 里相对主工作区的差异（合并前预览）。 */
export function worktreeDiff(cwd: string, worktreeDir: string): string | undefined {
  if (!isGitWorktree(cwd) || !fs.existsSync(worktreeDir)) return undefined
  try {
    return git(worktreeDir, ['diff', '--no-color', 'HEAD'])
  } catch {
    return undefined
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
