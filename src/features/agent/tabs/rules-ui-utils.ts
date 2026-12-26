/**
 * RulesTab 纯数据整形与草稿辅助（无 React / CSS / RPC 依赖，可在 node 环境单测）。
 */

export type RuleModeView = 'always' | 'specificFiles' | 'model'

export interface ModularRuleView {
  fileName: string
  path: string
  description: string
  mode: RuleModeView
  globs: string[]
  body: string
  raw: string
  digest: string
  matchedNow: boolean | null
}

export interface ChainItemView {
  path: string
  scope: string
  text: string
  truncated: boolean
  digest: string
  bytes: number
  kind: 'user' | 'project'
}

export interface RulesOverviewView {
  rootDir: string
  cwd: string
  rulesDir: string
  userFile: string
  chain: ChainItemView[]
  omitted: string[]
  totalBytes: number
  rules: ModularRuleView[]
  previewPrompt: string
}

export type ChainRowView = {
  key: string
  kind: 'user' | 'project'
  fileName: string
  path: string
  text: string
  scopeLabel: 'user' | 'project'
}

/** 组装左侧链文件列表：固定首行用户全局规则（未创建也可编辑），后跟项目链文件，按路径去重。 */
export function buildChainRows(overview: RulesOverviewView): ChainRowView[] {
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase()
  const userNorm = norm(overview.userFile)
  const rows: ChainRowView[] = []
  const seen = new Set<string>()
  const userChain = overview.chain.find((item) => norm(item.path) === userNorm || item.kind === 'user')
  rows.push({
    key: 'chain:user',
    kind: 'user',
    fileName: 'AGENTS.md',
    path: overview.userFile,
    text: userChain?.text ?? '',
    scopeLabel: 'user',
  })
  seen.add(userNorm)
  for (const item of overview.chain) {
    if (item.kind !== 'project') continue
    const k = norm(item.path)
    if (seen.has(k)) continue
    seen.add(k)
    const fileName = item.path.replace(/\\/g, '/').split('/').pop() || item.path
    rows.push({
      key: `chain:${k}`,
      kind: 'project',
      fileName,
      path: item.path,
      text: item.text,
      scopeLabel: 'project',
    })
  }
  return rows
}

export function parseGlobsInput(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of String(text ?? '').split(/[,，\n]/)) {
    const v = part.trim()
    if (v.length === 0 || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= 30) break
  }
  return out
}

export function formatGlobsInput(globs: readonly string[]): string {
  return globs.join(', ')
}

export interface RuleDraft {
  kind: 'user' | 'project' | 'rule'
  fileName: string
  path: string
  description: string
  mode: RuleModeView
  globsText: string
  content: string
  isNew: boolean
}

export function draftFromChainRow(row: ChainRowView): RuleDraft {
  return {
    kind: row.kind,
    fileName: row.fileName,
    path: row.path,
    description: '',
    mode: 'always',
    globsText: '',
    content: row.text,
    isNew: row.text.length === 0 && row.kind === 'project',
  }
}

export function draftFromModular(rule: ModularRuleView): RuleDraft {
  return {
    kind: 'rule',
    fileName: rule.fileName,
    path: rule.path,
    description: rule.description,
    mode: rule.mode,
    globsText: formatGlobsInput(rule.globs),
    content: rule.body,
    isNew: false,
  }
}

export function draftForNewModular(existingNames: readonly string[]): RuleDraft {
  let name = 'rule-1.md'
  for (let i = 1; i <= 99; i += 1) {
    const candidate = `rule-${i}.md`
    if (!existingNames.includes(candidate)) {
      name = candidate
      break
    }
  }
  return {
    kind: 'rule',
    fileName: name,
    path: '',
    description: '',
    mode: 'always',
    globsText: '',
    content: '',
    isNew: true,
  }
}

export function draftForNewProjectChain(fileName: string): RuleDraft {
  return {
    kind: 'project',
    fileName,
    path: '',
    description: '',
    mode: 'always',
    globsText: '',
    content: '',
    isNew: true,
  }
}
