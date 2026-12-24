import { describe, expect, it } from 'vitest'
import { shrinkForFirstTurn } from '../src/services/promptBudget.js'

const SKILLS = [
  '# 可用技能（命中本轮输入）',
  '下面只列摘要；需要完整步骤时调用 skill 工具按名加载正文。',
  '',
  '## 技能：alpha',
  '名称：alpha',
  '说明：第一个技能',
  '触发词：alpha',
  '',
  '## 技能：beta',
  '名称：beta',
  '说明：第二个技能',
  '触发词：beta',
].join('\n')

describe('shrinkForFirstTurn', () => {
  it('按技能块收缩，保留完整块（P1-12）', () => {
    const result = shrinkForFirstTurn({ skills: SKILLS, toolNames: ['a', 'b', 'c', 'd'], limit: 1 })
    expect(result.skills).toContain('## 技能：alpha')
    expect(result.skills).toContain('触发词：alpha')
    expect(result.skills).not.toContain('## 技能：beta')
    expect(result.shrunk).toBe(true)
  })

  it('保留多个技能块', () => {
    const result = shrinkForFirstTurn({ skills: SKILLS, toolNames: ['a'], limit: 2 })
    expect(result.skills).toContain('## 技能：alpha')
    expect(result.skills).toContain('## 技能：beta')
    expect(result.shrunk).toBe(false)
  })

  it('没有技能块时按行收缩', () => {
    const result = shrinkForFirstTurn({ skills: 'a\nb\nc\nd', toolNames: ['x'], limit: 2 })
    expect(result.skills).toBe('a\nb')
    expect(result.shrunk).toBe(true)
  })

  it('工具清单按 limit 截断', () => {
    const result = shrinkForFirstTurn({ skills: '', toolNames: ['a', 'b', 'c'], limit: 2 })
    expect(result.toolNames).toEqual(['a', 'b'])
  })

  it('空输入不炸', () => {
    const result = shrinkForFirstTurn({ skills: '', toolNames: [], limit: 3 })
    expect(result.skills).toBe('')
    expect(result.toolNames).toEqual([])
    expect(result.shrunk).toBe(false)
  })
})