import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyChangesAtomically, applyOpToText, opsFromEdits, parsePatch, type FileOp } from '../src/tools/patch.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-patch-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('patch 解析与结构化归一（E-5）', () => {
  it('Update 无 @@ 块给出警告；未知行与空行按规则处理；多 @@ 分块', () => {
    const empty = parsePatch('*** Begin Patch\n*** Update File: a.ts\n*** End Patch')
    expect(empty.ops).toEqual([])
    expect(empty.warnings.some((w) => w.includes('没有 @@ 块'))).toBe(true)

    const parsed = parsePatch(
      [
        '*** Update File: a.ts',
        '@@ -1 +1',
        ' keep',
        '?bad-line',
        '-old',
        '+new',
        '',
        '@@ -10 +10',
        '-x',
        '+y',
      ].join('\n'),
    )
    expect(parsed.warnings.some((w) => w.includes('无法识别的行'))).toBe(true)
    expect(parsed.ops).toHaveLength(2)
    expect(parsed.ops[0]).toMatchObject({ oldString: 'keep\nold\n', newString: 'keep\nnew\n' })
    expect(parsed.ops[1]).toMatchObject({ oldString: 'x', newString: 'y' })
  })

  it('Add 空内容；BEGIN/END 包裹；opsFromEdits 各分支', () => {
    expect(parsePatch('*** Begin Patch\n*** Add File: empty.txt\n*** End Patch').ops[0]).toEqual({ path: 'empty.txt', content: '' })
    expect(opsFromEdits('not-array')).toEqual([])
    expect(
      opsFromEdits([
        null,
        { path: '   ' },
        { path: 'del.ts', delete: true },
        { path: 'c.ts', content: 'body' },
        { path: 'u.ts', old_string: 'a', new_string: 'b', replace_all: true },
        { path: 'u.ts', old_string: 'a', replace_all: true },
        'bad',
      ]),
    ).toEqual([
      { path: 'del.ts', delete: true },
      { path: 'c.ts', content: 'body' },
      { path: 'u.ts', oldString: 'a', newString: 'b', replaceAll: true },
    ])
  })

  it('applyOpToText：append / content / delete 优先级', () => {
    expect(applyOpToText({ path: 'a', append: '!' }, 'hi')).toBe('hi!')
    expect(applyOpToText({ path: 'a', content: 'full', append: '!' }, 'hi')).toBe('full')
    expect(applyOpToText({ path: 'a', delete: true, content: 'full' }, 'hi')).toBe('')
  })
})

describe('applyChangesAtomically（E-5）', () => {
  const resolveIn = (root: string) => (rel: string) => path.join(root, rel)

  it('新建、多 op 叠加同一文件、删除与 append 成功落盘', () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'existing.txt'), 'hello world', 'utf8')
    fs.writeFileSync(path.join(root, 'remove.txt'), 'bye', 'utf8')
    const ops: FileOp[] = [
      { path: 'sub/new.txt', content: 'v1\n' },
      { path: 'sub/new.txt', append: 'v2\n' },
      { path: 'existing.txt', oldString: 'world', newString: 'wexora' },
      { path: 'remove.txt', delete: true },
    ]
    const result = applyChangesAtomically(root, ops, resolveIn(root))
    expect(result.rolledBack).toBe(false)
    expect(result.changes).toHaveLength(3)
    expect(fs.readFileSync(path.join(root, 'sub/new.txt'), 'utf8')).toBe('v1\nv2\n')
    expect(fs.readFileSync(path.join(root, 'existing.txt'), 'utf8')).toBe('hello wexora')
    expect(fs.existsSync(path.join(root, 'remove.txt'))).toBe(false)
    const newChange = result.changes.find((c) => c.target.endsWith('new.txt'))!
    expect(newChange.existed).toBe(false)
    expect(newChange.before).toBe('')
  })

  it('写入中途失败回滚：已改文件恢复原内容、新建文件被清理', () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'keep.txt'), 'ORIGINAL', 'utf8')
    const realRename = fs.renameSync
    let calls = 0
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      calls += 1
      if (calls === 2) throw new Error('simulated ENOSPC')
      return realRename(src, dest)
    })
    expect(() =>
      applyChangesAtomically(
        root,
        [
          { path: 'keep.txt', oldString: 'ORIGINAL', newString: 'CHANGED' },
          { path: 'brand-new.txt', content: 'new content' },
        ],
        resolveIn(root),
      ),
    ).toThrow(/写入失败，已回滚/)
    expect(fs.readFileSync(path.join(root, 'keep.txt'), 'utf8')).toBe('ORIGINAL')
    expect(fs.existsSync(path.join(root, 'brand-new.txt'))).toBe(false)
  })

  it('准备阶段 old_string 未命中时不写任何文件', () => {
    const root = makeTempDir()
    fs.writeFileSync(path.join(root, 'a.txt'), 'unchanged', 'utf8')
    expect(() =>
      applyChangesAtomically(
        root,
        [
          { path: 'a.txt', oldString: 'unchanged', newString: 'changed' },
          { path: 'a.txt', oldString: 'missing', newString: 'x' },
        ],
        resolveIn(root),
      ),
    ).toThrow(/未命中/)
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('unchanged')
  })
})
