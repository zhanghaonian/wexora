import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildProjectRulesSnapshot,
  buildRulesPromptBlock,
  deleteModularRulePayload,
  globToRegExp,
  listModularRules,
  matchesAnyGlob,
  parseRuleText,
  saveRulePayload,
  selectActiveRules,
  serializeRuleText,
} from '../src/services/rules.js'

let suiteRoot = ''
let projectDir = ''
let userRuleFile = ''

beforeAll(() => {
  suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wexora-rules-test-'))
  process.env.WEXORA_SERVER_DATA = path.join(suiteRoot, 'data')
  projectDir = path.join(suiteRoot, 'repo')
  fs.mkdirSync(path.join(projectDir, '.git'), { recursive: true })
  userRuleFile = path.join(suiteRoot, 'user-AGENTS.md')
  process.env.WEXORA_INSTRUCTION_USER_FILE = userRuleFile
})

afterAll(() => {
  try {
    fs.rmSync(suiteRoot, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

describe('模块化规则解析与生效方式', () => {
  it('parseRuleText / serializeRuleText 往返无损，兼容 alwaysApply 与无 frontmatter', () => {
    const raw = serializeRuleText({ description: '组件规范', mode: 'specificFiles', globs: ['src/**/*.tsx', 'src/*.ts'] }, '使用函数组件与 hooks。')
    const parsed = parseRuleText(raw)
    expect(parsed.description).toBe('组件规范')
    expect(parsed.mode).toBe('specificFiles')
    expect(parsed.globs).toEqual(['src/**/*.tsx', 'src/*.ts'])
    expect(parsed.body).toBe('使用函数组件与 hooks。')

    expect(parseRuleText('---\nalwaysApply: true\n---\n始终用中文注释').mode).toBe('always')
    const compat = parseRuleText('---\nalwaysApply: false\ndescription: API 规范\nglobs: src/**/*.ts, server/**\n---\n接口返回统一驼峰')
    expect(compat.mode).toBe('specificFiles')
    expect(compat.globs).toEqual(['src/**/*.ts', 'server/**'])
    expect(parseRuleText('普通规则正文').mode).toBe('always')
  })

  it('globToRegExp 支持 ** 跨目录、单层 *、花括号扩展与 Windows 反斜杠路径', () => {
    expect(globToRegExp('src/**/*.ts').test('src/index.ts')).toBe(true)
    expect(globToRegExp('src/**/*.ts').test('src/a/b/c.ts')).toBe(true)
    expect(globToRegExp('*.tsx').test('src/App.tsx')).toBe(false)
    expect(globToRegExp('**/*.{ts,tsx}').test('src/App.tsx')).toBe(true)
    expect(matchesAnyGlob(['src\\components\\Button.tsx'], ['src/**/*.tsx'])).toBe(true)
  })

  it('selectActiveRules 与 buildRulesPromptBlock 三种模式分流正确，model 只进索引', () => {
    const rules = [
      { fileName: 'a.md', path: '/p/a.md', description: '全局规则', mode: 'always' as const, globs: [], body: '永远写测试' },
      { fileName: 'b.md', path: '/p/b.md', description: 'TS 规则', mode: 'specificFiles' as const, globs: ['src/**/*.ts'], body: '严格类型' },
      { fileName: 'c.md', path: '/p/c.md', description: '部署手册', mode: 'model' as const, globs: [], body: '部署全文机密内容' },
    ]
    const sel = selectActiveRules(rules, { text: '请修改 src/services/auth.ts' })
    expect(sel.always.map((r) => r.fileName)).toEqual(['a.md'])
    expect(sel.specific.map((r) => r.fileName)).toEqual(['b.md'])
    expect(sel.modelIndex.map((r) => r.fileName)).toEqual(['c.md'])

    const block = buildRulesPromptBlock(sel)
    expect(block).toContain('永远写测试')
    expect(block).toContain('严格类型')
    expect(block).toContain('部署手册')
    expect(block).toContain('/p/c.md')
    expect(block).not.toContain('部署全文机密内容') // model 模式不展开全文
  })

  it('文件系统读写、路径越界拦截与快照预览', () => {
    // 非法文件名与越界必须抛错
    expect(() => saveRulePayload({ kind: 'rule', cwd: projectDir, fileName: '../evil.md', content: 'x' })).toThrow()
    expect(() => saveRulePayload({ kind: 'project', cwd: projectDir, fileName: 'package.json', content: 'x' })).toThrow()
    expect(() =>
      saveRulePayload({ kind: 'rule', cwd: projectDir, fileName: 'ts.md', mode: 'specificFiles', globs: [], content: 'x' }),
    ).toThrow()
    expect(() =>
      saveRulePayload({ kind: 'rule', cwd: projectDir, fileName: 'm.md', mode: 'model', description: '', content: 'x' }),
    ).toThrow()

    // 合法保存：用户级 + 项目级 + 模块规则
    saveRulePayload({ kind: 'user', cwd: '', content: '用户全局规则：回复用中文' })
    saveRulePayload({ kind: 'project', cwd: projectDir, fileName: 'AGENTS.md', content: '项目 AGENTS 规则：pnpm 管理依赖' })
    saveRulePayload({
      kind: 'rule',
      cwd: projectDir,
      fileName: 'commit-style.md',
      mode: 'always',
      description: '提交规范',
      content: '提交信息用 Conventional Commits',
    })
    saveRulePayload({
      kind: 'rule',
      cwd: projectDir,
      fileName: 'deploy.md',
      mode: 'model',
      description: '需要部署到生产时阅读',
      content: '生产部署步骤全文',
    })

    expect(fs.existsSync(path.join(projectDir, '.wexora', 'rules', 'commit-style.md'))).toBe(true)
    expect(listModularRules(projectDir)).toHaveLength(2)

    const snap = buildProjectRulesSnapshot(projectDir)
    expect(snap.rootDir).toBe(projectDir)
    expect(snap.chain.some((c) => c.kind === 'user' && c.text.includes('回复用中文'))).toBe(true)
    expect(snap.chain.some((c) => c.kind === 'project' && c.text.includes('pnpm 管理依赖'))).toBe(true)
    expect(snap.rules).toHaveLength(2)
    expect(snap.previewPrompt).toContain('提交信息用 Conventional Commits')
    expect(snap.previewPrompt).toContain('需要部署到生产时阅读')
    expect(snap.previewPrompt).not.toContain('生产部署步骤全文')

    const del = deleteModularRulePayload(projectDir, 'commit-style.md')
    expect(del.deleted).toBe(true)
    expect(fs.existsSync(path.join(projectDir, '.wexora', 'rules', 'commit-style.md'))).toBe(false)
    expect(deleteModularRulePayload(projectDir, 'commit-style.md').deleted).toBe(false)
  })
})
