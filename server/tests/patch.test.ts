import { describe, expect, it } from 'vitest'
import { applyOpToText, opsFromEdits, parsePatch } from '../src/tools/patch.js'

describe('Codex 风格补丁解析', () => {
  it('解析 Update / Add / Delete', () => {
    const { ops } = parsePatch(
      [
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
      ].join('\n'),
    )
    expect(ops).toHaveLength(3)
    expect(ops[0]).toMatchObject({ path: 'a.ts', oldString: 'const a = 1\nconst b = 2', newString: 'const a = 1\nconst b = 20' })
    expect(ops[1]).toMatchObject({ path: 'c.ts', content: 'export const d = 4\n' })
    expect(ops[2]).toMatchObject({ path: 'b.ts', delete: true })
  })

  it('容忍没有 Begin/End 包裹', () => {
    const { ops } = parsePatch('*** Update File: a.ts\n@@\n-x\n+y')
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ path: 'a.ts', oldString: 'x', newString: 'y' })
  })

  it('多个 @@ 块拆成多个 op', () => {
    const { ops } = parsePatch(
      ['*** Begin Patch', '*** Update File: a.ts', '@@', '-a', '+A', '@@', '-b', '+B', '*** End Patch'].join('\n'),
    )
    expect(ops).toHaveLength(2)
    expect(ops[0]?.newString).toBe('A')
    expect(ops[1]?.newString).toBe('B')
  })

  it('无法识别的行进 warnings 而不是静默丢弃', () => {
    const { ops, warnings } = parsePatch(
      ['*** Begin Patch', '*** Update File: a.ts', '@@', '?weird', '-a', '+A', '*** End Patch'].join('\n'),
    )
    expect(warnings.length).toBeGreaterThan(0)
    expect(ops).toHaveLength(1)
  })

  it('空补丁返回空 ops', () => {
    expect(parsePatch('').ops).toEqual([])
  })
})

describe('结构化 edits', () => {
  it('content / old_string / delete 三种形态', () => {
    const ops = opsFromEdits([
      { path: 'a.ts', content: 'x' },
      { path: 'b.ts', old_string: 'y', new_string: 'Y', replace_all: true },
      { path: 'c.ts', delete: true },
    ])
    expect(ops).toHaveLength(3)
    expect(ops[0]).toMatchObject({ path: 'a.ts', content: 'x' })
    expect(ops[1]).toMatchObject({ path: 'b.ts', oldString: 'y', newString: 'Y', replaceAll: true })
    expect(ops[2]).toMatchObject({ path: 'c.ts', delete: true })
  })

  it('跳过没有 path 的条目', () => {
    expect(opsFromEdits([{ content: 'x' }, null, 'nope'])).toEqual([])
  })

  it('非数组返回空', () => {
    expect(opsFromEdits(undefined)).toEqual([])
    expect(opsFromEdits('nope')).toEqual([])
  })
})

describe('op 应用到文本', () => {
  it('content 覆盖', () => {
    expect(applyOpToText({ path: 'a', content: 'new' }, 'old')).toBe('new')
  })

  it('append 追加', () => {
    expect(applyOpToText({ path: 'a', append: '!' }, 'hi')).toBe('hi!')
  })

  it('delete 清空', () => {
    expect(applyOpToText({ path: 'a', delete: true }, 'hi')).toBe('')
  })

  it('精确替换', () => {
    expect(applyOpToText({ path: 'a', oldString: 'x', newString: 'y' }, 'a x b')).toBe('a y b')
  })

  it('replace_all 替换全部', () => {
    expect(applyOpToText({ path: 'a', oldString: 'x', newString: 'y', replaceAll: true }, 'x x')).toBe('y y')
  })

  it('old_string 未命中抛错', () => {
    expect(() => applyOpToText({ path: 'a', oldString: 'zzz', newString: 'y' }, 'abc')).toThrow(/未命中/)
  })

  it('old_string 多次出现且未开 replace_all 抛错', () => {
    expect(() => applyOpToText({ path: 'a', oldString: 'x', newString: 'y' }, 'x x')).toThrow(/出现 2 次/)
  })

  it('old_string 为空抛错', () => {
    expect(() => applyOpToText({ path: 'a', oldString: '', newString: 'y' }, 'abc')).toThrow(/不能为空/)
  })
})