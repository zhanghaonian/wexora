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
