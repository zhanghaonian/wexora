import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// Windows 上每次 git 子进程启动约 1–3s，集成用例超时单独放宽到 30s。
const GIT_TEST_TIMEOUT = 30_000
import {
  currentWorktreeTree,
  diffTrees,
  isGitRepo,
  listTurnSnapshots,
  readTreeFile,
  restoreWorktreeSnapshot,
  runGit,
  snapshotWorktree,
} from '../src/services/git.js'
import { canDeleteCreatedFile, reverseEditContent } from '../src/services/editReview.js'

let tmp = ''

function readNorm(file: string): string {
  return fs.readFileSync(file, 'utf8').split('\r\n').join('\n')
}

async function initRepo(dir: string): Promise<void> {
  await runGit(['init'], { cwd: dir })
  await runGit(['config', 'user.name', 'Test'], { cwd: dir })
  await runGit(['config', 'user.email', 'test@example.com'], { cwd: dir })
  await runGit(['config', 'commit.gpgsign', 'false'], { cwd: dir })
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-cp-test-'))
  await initRepo(tmp)
})

afterEach(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* 临时目录清理失败不影响断言 */
  }
})

describe('git 工作区快照（A1）', () => {
  it('快照保留未提交改动且不碰真实 index/HEAD；恢复按差集精确回写', async () => {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'base\n')
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'b-base\n')
    fs.writeFileSync(path.join(tmp, '.gitignore'), '*.log\n')
    await runGit(['add', '.'], { cwd: tmp })
    await runGit(['commit', '-m', 'init'], { cwd: tmp })

    // 用户在回合前已有未提交修改与未跟踪文件。
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'base\nuser-uncommitted\n')
    fs.writeFileSync(path.join(tmp, 'keep.log'), 'ignored-content')

    const statusBefore = (await runGit(['status', '--porcelain'], { cwd: tmp })).stdout
    const headBefore = (await runGit(['rev-parse', 'HEAD'], { cwd: tmp })).stdout

    const snap = await snapshotWorktree(tmp, 's-demo/t1')
    expect(snap.available).toBe(true)
    expect(snap.ref).toBe('refs/wexora/checkpoints/s-demo/t1')

    // 快照后真实索引和 HEAD 完全未变，工作区状态也未变。
    expect((await runGit(['status', '--porcelain'], { cwd: tmp })).stdout).toBe(statusBefore)
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: tmp })).stdout).toBe(headBefore)

    // 模拟本回合工具改了 a.txt、删了 b.txt、新增了 new.txt、忽略了 ignored.log。
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'base\nagent-broken\n')
    fs.rmSync(path.join(tmp, 'b.txt'))
    fs.writeFileSync(path.join(tmp, 'new.txt'), 'created-by-agent\n')
    fs.writeFileSync(path.join(tmp, 'new.log'), 'should-not-track\n')

    const curTree = await currentWorktreeTree(tmp)
    expect(curTree).not.toBeNull()
    const changes = await diffTrees(tmp, snap.tree!, curTree!)
    const byPath = new Map(changes.map((c) => [c.path, c.status]))
    expect(byPath.get('a.txt')).toBe('modified')
    expect(byPath.get('b.txt')).toBe('deleted')
    expect(byPath.get('new.txt')).toBe('added')
    expect(byPath.has('keep.log')).toBe(false)
    expect(byPath.has('new.log')).toBe(false)

    const restored = await restoreWorktreeSnapshot(tmp, snap.commit!, snap.commit!)
    expect(restored.restored).toContain('a.txt')
    expect(restored.restored).toContain('b.txt')
    expect(restored.deleted).toContain('new.txt')
    expect(readNorm(path.join(tmp, 'a.txt'))).toBe('base\nuser-uncommitted\n')
    expect(readNorm(path.join(tmp, 'b.txt'))).toBe('b-base\n')
    expect(fs.existsSync(path.join(tmp, 'new.txt'))).toBe(false)
    // HEAD 与真实索引仍未被改动。
    expect((await runGit(['rev-parse', 'HEAD'], { cwd: tmp })).stdout).toBe(headBefore)

    const listed = await listTurnSnapshots(tmp, 's-demo')
    expect(listed.map((s) => s.turn)).toEqual([1])
    expect(await readTreeFile(tmp, snap.commit!, 'a.txt')).toBe('base\nuser-uncommitted\n')
  }, GIT_TEST_TIMEOUT)

  it('子目录 cwd 只恢复目录范围内的文件，不越界碰兄弟目录', async () => {
    fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'sibling'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'sub', 'x.txt'), 'x0\n')
    fs.writeFileSync(path.join(tmp, 'sibling', 'y.txt'), 'y0\n')
    await runGit(['add', '.'], { cwd: tmp })
    await runGit(['commit', '-m', 'init'], { cwd: tmp })

    const subCwd = path.join(tmp, 'sub')
    expect(await isGitRepo(subCwd)).toBe(true)
    const snap = await snapshotWorktree(subCwd, 's-sub/t1')

    fs.writeFileSync(path.join(subCwd, 'x.txt'), 'x-agent\n')
    fs.writeFileSync(path.join(tmp, 'sibling', 'y.txt'), 'y-external-change\n')

    await restoreWorktreeSnapshot(subCwd, snap.commit!, snap.commit!)
    expect(readNorm(path.join(subCwd, 'x.txt'))).toBe('x0\n')
    // 兄弟目录的改动不受影响。
    expect(readNorm(path.join(tmp, 'sibling', 'y.txt'))).toBe('y-external-change\n')
  }, GIT_TEST_TIMEOUT)

  it('没有任何 commit 的新初始化仓库也能打工作区快照', async () => {
    fs.writeFileSync(path.join(tmp, 'fresh.txt'), 'v1\n')
    const snap = await snapshotWorktree(tmp, 's-fresh/t1')
    expect(snap.available).toBe(true)
    fs.writeFileSync(path.join(tmp, 'fresh.txt'), 'v2\n')
    await restoreWorktreeSnapshot(tmp, snap.commit!, snap.commit!)
    expect(readNorm(path.join(tmp, 'fresh.txt'))).toBe('v1\n')
  }, GIT_TEST_TIMEOUT)
})

describe('单段 Diff 反向撤销（A2）', () => {
  it('唯一匹配时替换回 oldText 并保留 CRLF', () => {
    const r = reverseEditContent('line1\r\nnew line\r\nline3\r\n', 'old line', 'new line')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.nextContent).toBe('line1\r\nold line\r\nline3\r\n')
  })

  it('文件后续被改动找不到原文时拒绝覆盖', () => {
    const r = reverseEditContent('totally different content', 'old line', 'new line')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('NOT_FOUND')
  })

  it('多处匹配时返回 AMBIGUOUS 不盲改', () => {
    const r = reverseEditContent('dup\ndup\n', 'orig', 'dup')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.code).toBe('AMBIGUOUS')
  })

  it('新建文件撤销校验当前内容未被后续修改', () => {
    expect(canDeleteCreatedFile('abc\r\ndef', 'abc\ndef')).toBe(true)
    expect(canDeleteCreatedFile('abc\nEDITED', 'abc\ndef')).toBe(false)
  })
})
