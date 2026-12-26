import { describe, expect, it } from 'vitest'
import {
  buildChainRows,
  draftForNewModular,
  draftFromModular,
  formatGlobsInput,
  parseGlobsInput,
  type RulesOverviewView,
} from '@/features/agent/tabs/rules-ui-utils'
import { zh as agentZh, en as agentEn } from '@/features/agent/locales'
import { zh as chatZh, en as chatEn } from '@/features/chat/locales'

describe('rules-ui-utils 列表组装与草稿辅助', () => {
  const baseOverview: RulesOverviewView = {
    rootDir: 'D:\\repo',
    cwd: 'D:\\repo\\sub',
    rulesDir: 'D:\\repo\\.wexora\\rules',
    userFile: 'C:\\Users\\me\\.wexora\\AGENTS.md',
    chain: [
      {
        path: 'C:\\Users\\me\\.wexora\\AGENTS.md',
        scope: 'user',
        text: '用户全局内容',
        truncated: false,
        digest: 'u1',
        bytes: 10,
        kind: 'user',
      },
      {
        path: 'D:\\repo\\AGENTS.md',
        scope: 'D:\\repo',
        text: '项目根规则',
        truncated: false,
        digest: 'p1',
        bytes: 12,
        kind: 'project',
      },
      {
        path: 'D:\\repo\\sub\\AGENTS.local.md',
        scope: 'D:\\repo\\sub',
        text: '本地覆盖规则',
        truncated: false,
        digest: 'p2',
        bytes: 15,
        kind: 'project',
      },
    ],
    omitted: [],
    totalBytes: 37,
    rules: [
      {
        fileName: 'commit.md',
        path: 'D:\\repo\\.wexora\\rules\\commit.md',
        description: '提交规范',
        mode: 'specificFiles',
        globs: ['src/**', '*.ts'],
        body: '规范正文',
        raw: '...',
        digest: 'r1',
        matchedNow: true,
      },
    ],
    previewPrompt: '',
  }

  it('buildChainRows 用户全局固定首行且不与 chain 用户项重复，项目链按序去重', () => {
    const rows = buildChainRows(baseOverview)
    expect(rows.map((r) => r.kind)).toEqual(['user', 'project', 'project'])
    expect(rows[0]!.text).toBe('用户全局内容')
    expect(rows[1]!.fileName).toBe('AGENTS.md')
    expect(rows[2]!.fileName).toBe('AGENTS.local.md')
  })

  it('buildChainRows 用户文件未创建时也能生成可编辑的首行', () => {
    const empty = buildChainRows({ ...baseOverview, chain: [] })
    expect(empty).toHaveLength(1)
    expect(empty[0]!.kind).toBe('user')
    expect(empty[0]!.text).toBe('')
    expect(empty[0]!.path).toBe(baseOverview.userFile)
  })

  it('globs 输入解析支持中英文逗号/换行/去重与格式化往返', () => {
    expect(parseGlobsInput(' src/**, src/*.ts，tests/** \n src/** ')).toEqual(['src/**', 'src/*.ts', 'tests/**'])
    expect(formatGlobsInput(['a/**', 'b.ts'])).toBe('a/**, b.ts')
    expect(draftForNewModular(['rule-1.md']).fileName).toBe('rule-2.md')
    const d = draftFromModular(baseOverview.rules[0]!)
    expect(d.globsText).toBe('src/**, *.ts')
    expect(d.isNew).toBe(false)
  })

  it('agent 与 chat locale 双语键集完全一致且新词条非空', () => {
    expect(Object.keys(agentEn).sort()).toEqual(Object.keys(agentZh).sort())
    expect(Object.keys(chatEn).sort()).toEqual(Object.keys(chatZh).sort())
    for (const k of ['tabRules', 'rulesSave', 'rulesModeAlways', 'memoryInjectToggle', 'memoryAutoExtractToggle'] as const) {
      expect(String((agentZh as Record<string, string>)[k] ?? '').length).toBeGreaterThan(0)
      expect(String((agentEn as Record<string, string>)[k] ?? '').length).toBeGreaterThan(0)
    }
    for (const k of ['openRulesPage', 'openMemoryPage'] as const) {
      expect(String((chatZh as Record<string, string>)[k] ?? '').length).toBeGreaterThan(0)
      expect(String((chatEn as Record<string, string>)[k] ?? '').length).toBeGreaterThan(0)
    }
  })
})
