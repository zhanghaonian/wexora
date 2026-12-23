/**
 * 项目级 agent 定义文件（P4-6）。
 *
 * 对齐 `.claude/agents/*.md` 的形态：
 *
 *   ---
 *   name: reviewer
 *   description: 审查代码
 *   tools: read_file, search_text
 *   model: sonnet
 *   maxTurns: 12
 *   ---
 *   你是审查员。……
 *
 * 加载顺序：`<workspace>/.wexora/agents/*.md`，再合并
 * `<workspace>/.claude/agents/*.md`（同名时 `.wexora` 优先）。
 *
 * 为什么做成文件而不是设置项：团队要把「项目专用子代理」提交进仓库共享，
 * 设置项做不到这一点。
 */
import fs from 'node:fs'
import path from 'node:path'

export interface AgentFileDefinition {
  name: string
  description: string
  prompt: string
  tools?: string[]
  model?: string
  maxTurns?: number
  /** 定义来源（绝对路径），便于报错时定位。 */
  source: string
}

/** 解析 YAML frontmatter 的子集：`key: value` 与 `key: a, b, c`。 */
function parseFrontmatter(text: string): { data: Record<string, string>; body: string } {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { data: {}, body: normalized }
  const end = normalized.indexOf('\n---', 4)
  if (end < 0) return { data: {}, body: normalized }
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n+/, '')
  const data: Record<string, string> = {}
  for (const line of header.split('\n')) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (match === null) continue
    data[match[1] as string] = (match[2] as string).trim().replace(/^["']|["']$/g, '')
  }
  return { data, body }
}

function splitList(value: string | undefined): string[] | undefined {
  if (value === undefined || value.length === 0) return undefined
  const items = value
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  return items.length === 0 ? undefined : items
}

function loadDir(dir: string, out: Map<string, AgentFileDefinition>): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const full = path.join(dir, entry.name)
    let text: string
    try {
      text = fs.readFileSync(full, 'utf8')
    } catch {
      continue
    }
    const { data, body } = parseFrontmatter(text)
    const name = data.name ?? entry.name.replace(/\.md$/i, '')
    if (name.length === 0) continue
    const maxTurns = data.maxTurns === undefined ? undefined : Number.parseInt(data.maxTurns, 10)
    out.set(name, {
      name,
      description: data.description ?? '',
      prompt: body.trim(),
      ...(splitList(data.tools) === undefined ? {} : { tools: splitList(data.tools) }),
      ...(data.model === undefined ? {} : { model: data.model }),
      ...(maxTurns === undefined || !Number.isFinite(maxTurns) ? {} : { maxTurns }),
      source: full,
    })
  }
}

/**
 * 加载工作区里的 agent 定义文件。
 *
 * `.wexora/agents` 优先于 `.claude/agents`（同名覆盖）。
 */
export function loadAgentFiles(workspaceRoot: string): AgentFileDefinition[] {
  const merged = new Map<string, AgentFileDefinition>()
  // 先加载 .claude，再用 .wexora 覆盖。
  loadDir(path.join(workspaceRoot, '.claude', 'agents'), merged)
  loadDir(path.join(workspaceRoot, '.wexora', 'agents'), merged)
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** 按名字查一个 agent 定义。 */
export function findAgentFile(workspaceRoot: string, name: string): AgentFileDefinition | undefined {
  return loadAgentFiles(workspaceRoot).find((item) => item.name === name)
}