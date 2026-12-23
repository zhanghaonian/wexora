import { describe, expect, it } from 'vitest'
import { unifiedDiff } from '../src/utils/diff.js'

describe('unifiedDiff', () => {
  it('相同内容返回 changed=false', () => {
    const result = unifiedDiff('a\nb\n', 'a\nb\n')
    expect(result.changed).toBe(false)
    expect(result.diff).toBe('')
  })

  it('单行改动产生 -/+ 行', () => {
    const result = unifiedDiff('one\ntwo\nthree\n', 'one\nTWO\nthree\n')
    expect(result.changed).toBe(true)
    expect(result.diff).toContain('-two')
    expect(result.diff).toContain('+TWO')
  })

  it('新增行', () => {
    const result = unifiedDiff('a\n', 'a\nb\n')
    expect(result.diff).toContain('+b')
  })

  it('删除行', () => {
    const result = unifiedDiff('a\nb\n', 'a\n')
    expect(result.diff).toContain('-b')
  })

  it('空 -> 有内容', () => {
    const result = unifiedDiff('', 'x\n')
    expect(result.changed).toBe(true)
    expect(result.diff).toContain('+x')
  })

  it('有内容 -> 空', () => {
    const result = unifiedDiff('x\n', '')
    expect(result.changed).toBe(true)
    expect(result.diff).toContain('-x')
  })

  it('CRLF 与 LF 的行内容相同（changed 仍按原始字符串判定）', () => {
    // unifiedDiff 先比原始字符串，再按行归一化；所以 CRLF ≠ LF 时 changed=true，
    // 但 diff 里不会出现任何 -/+ 行。
    const result = unifiedDiff('a\r\nb\r\n', 'a\nb\n')
    expect(result.changed).toBe(true)
    expect(result.diff).not.toContain('-a')
    expect(result.diff).not.toContain('+a')
  })

  it('超长文件退化为摘要而不是爆内存', () => {
    const before = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n')
    const after = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join('\n')
    const result = unifiedDiff(before, after)
    expect(result.truncated).toBe(true)
    expect(result.diff).toContain('文件过大')
  })

  it('返回 before / after 原文', () => {
    const result = unifiedDiff('a\n', 'b\n')
    expect(result.before).toBe('a\n')
    expect(result.after).toBe('b\n')
  })
})