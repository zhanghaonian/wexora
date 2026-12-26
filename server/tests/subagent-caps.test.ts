import { describe, expect, it } from 'vitest'
import { intersectCapabilities, isNarrowed } from '../src/services/subagentCaps.js'
import { describeTools } from '../src/services/toolDescribe.js'
import { parseInstructionText } from '../src/services/instructionFiles.js'

describe('子智能体能力交集（P1-8 / P4-7）', () => {
  it('工具取交、沙箱取严', () => {
    const merged = intersectCapabilities(
      { tools: ['a', 'b', 'c'], sandbox: 'workspace' },
      { tools: ['b', 'c', 'd'], sandbox: 'full' },
    )
    expect(merged.tools).toEqual(['b', 'c'])
    expect(merged.sandbox).toBe('workspace')
  })

  it('写范围取交', () => {
    const merged = intersectCapabilities(
      { writeScope: ['/w/src', '/w/docs'] },
      { writeScope: ['/w/docs', '/w/tmp'] },
    )
    expect(merged.writeScope).toEqual(['/w/docs'])
  })

  it('父未限制则继承子声明', () => {
    const merged = intersectCapabilities({}, { tools: ['x'], sandbox: 'full' })
    expect(merged.tools).toEqual(['x'])
    expect(merged.sandbox).toBe('full')
  })

  it('沙箱取严（none < workspace < full）', () => {
    expect(intersectCapabilities({ sandbox: 'full' }, { sandbox: 'none' }).sandbox).toBe('none')
    expect(intersectCapabilities({ sandbox: 'none' }, { sandbox: 'full' }).sandbox).toBe('none')
  })

  it('交集为空时工具为空数组', () => {
    const merged = intersectCapabilities({ tools: ['a'] }, { tools: ['b'] })
    expect(merged.tools).toEqual([])
  })

  it('isNarrowed 检测被收窄', () => {
    expect(
      isNarrowed({ tools: ['a', 'b'] }, { tools: ['a', 'b', 'c'] }),
    ).toBe(true)
    expect(isNarrowed({ tools: ['a', 'b', 'c'] }, { tools: ['a'] })).toBe(false)
    expect(isNarrowed({ sandbox: 'workspace' }, { sandbox: 'full' })).toBe(true)
  })
})

describe('X-8 / X-7 描述与指令解析纯函数', () => {
  it('X-8 describeTools compact：描述 ≤120 字且 schema 只留顶层 type/required', () => {
    const tools = [
      {
        name: 'read_file',
        description: '很长的一段工具说明。'.repeat(30),
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string', description: '详细说明'.repeat(20) }, offset: { type: 'number' } },
          required: ['path'],
        },
      },
    ]
    const compact = describeTools(tools, { mode: 'compact' })
    expect(compact[0]!.description.length).toBeLessThanOrEqual(120)
    expect(JSON.stringify(compact[0]!.inputSchema).length).toBeLessThanOrEqual(500)
    expect(compact[0]!.inputSchema).toEqual({ type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' } }, required: ['path'] })
    expect(tools[0]!.description.length).toBeGreaterThan(120)
    expect(describeTools(tools, { mode: 'full' })[0]).toBe(tools[0])
  })

  it('X-7 parseInstructionText：guidance 合并、Contract 与未知段进 ignored 且内容仍保留', () => {
    const parsed = parseInstructionText('前言规范\n\n## guidance\n槽位指引\n\n## Contract\n契约文字\n\n## Custom\n自定义段正文')
    expect(parsed.guidance).toContain('前言规范')
    expect(parsed.guidance).toContain('槽位指引')
    expect(parsed.guidance).toContain('契约文字')
    expect(parsed.ignored).toContain('Contract')
    expect(parsed.ignored).toContain('Custom')
    expect(parsed.ignored).not.toContain('guidance')
  })
})