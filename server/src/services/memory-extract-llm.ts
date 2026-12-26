/**
 * 可选的 LLM 语义记忆提炼（与零模型消耗的启发式 `extractFromTranscript` 并存）。
 *
 * 设计约束：
 * - 默认不启用（`wexora-memory.autoExtractMode` 默认 `'heuristic'`）；
 * - 提示词携带已有记忆摘要列表做语义去重（防止换种说法反复写入近似事实）；
 * - 解析容错：剥离 ```json 围栏、截取首尾方括号、字段白名单校验、批次内去重、最多 5 条；
 * - 提炼结果统一 `source: 'auto-llm'`、`untrusted: true`（在提示词中标注参考信息，不凌驾工具实测证据）；
 * - LLM 调用失败向调用方抛错，由 index.ts 的异步包装捕获记日志，绝不影响会话回合。
 */
import type { MemoryScope } from './memory.js'

export interface LlmMemoryCandidate {
  text: string
  scope: 'global' | 'workspace'
  tags: string[]
}

export interface LlmMemoryExtractDeps {
  complete: (
    messages: Array<{ role: string; content: string }>,
    system: string,
    meta: { maxOutputTokens: number; timeoutMs: number },
  ) => Promise<string>
  listExisting: () => Array<{ text: string; scope: string }>
  remember: (input: {
    text: string
    scope: MemoryScope
    scopeId?: string
    tags: string[]
    source: string
    untrusted: boolean
    weight?: number
  }) => unknown
}

const MAX_ITEMS_PER_TURN = 5
const MAX_MSG_CHARS = 2_000
const MAX_TOTAL_TRANSCRIPT_CHARS = 16_000

/** 构造记忆提炼的 system 与用户消息（纯函数可单测）。 */
export function buildLlmMemoryExtractPrompt(
  messages: ReadonlyArray<{ role: string; content: string }>,
  existing: ReadonlyArray<{ text: string; scope: string }>,
  hasWorkspace: boolean,
): { system: string; user: string } {
  const system = [
    '你是记忆整理器。从最近的对话片段中提炼值得跨会话长期记住的事实，严格只输出 JSON 数组（不要 Markdown 代码围栏、不要任何解释文字）。',
    '每个元素格式为 {"text":"...","scope":"global 或 workspace","tags":["标签"]}。规则：',
    '1. scope="global" 用于用户个人的长期偏好、称呼、语言、回复风格、通用工作习惯；',
    hasWorkspace
      ? '2. scope="workspace" 仅用于当前项目/工作区专属的约定（如包管理器、构建测试命令、目录结构约定、端口、架构决策）；'
      : '2. 当前没有工作区上下文，所有条目 scope 必须填 "global"；',
    '3. 只提炼未来多轮仍会稳定有用的信息，忽略一次性临时任务、临时报错、寒暄与模型客套话；',
    '4. text 为 10–120 字的自包含陈述句（脱离当前对话也能读懂），每轮最多 5 条；',
    '5. 对照下方「已有记忆」，语义相同或只是换种说法的不要重复输出；',
    '6. 若没有值得新增的内容，直接输出 []。',
  ].join('\n')

  const existingBlock =
    existing.length === 0
      ? '（暂无已有记忆）'
      : existing.slice(0, 60).map((item) => `- [${item.scope}] ${item.text}`).join('\n')

  const transcriptLines: string[] = []
  let used = 0
  for (const m of messages.slice(-12)) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const content = String(m.content ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_MSG_CHARS)
    if (content.length === 0 || used + content.length > MAX_TOTAL_TRANSCRIPT_CHARS) continue
    transcriptLines.push(`${m.role === 'user' ? '用户' : '助手'}：${content}`)
    used += content.length
  }

  const user = [
    '## 已有记忆（请勿重复输出语义相同项）',
    existingBlock,
    '',
    '## 最近对话片段',
    transcriptLines.length > 0 ? transcriptLines.join('\n') : '（空）',
  ].join('\n')

  return { system, user }
}

function parseTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const t = item.trim().slice(0, 24)
    if (t.length > 0 && !out.includes(t)) out.push(t)
    if (out.length >= 3) break
  }
  return out
}

/** 从模型回复中容错解析记忆候选 JSON 数组；解析失败或空结果返回 []。 */
export function parseLlmMemoryCandidates(rawReply: string, hasWorkspace: boolean): LlmMemoryCandidate[] {
  let text = String(rawReply ?? '').trim()
  if (text.length === 0) return []
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence !== null) text = fence[1]!.trim()

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    const start = text.indexOf('[')
    const end = text.lastIndexOf(']')
    if (start < 0 || end <= start) return []
    try {
      parsed = JSON.parse(text.slice(start, end + 1))
    } catch {
      return []
    }
  }
  if (!Array.isArray(parsed)) return []

  const out: LlmMemoryCandidate[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (typeof rec.text !== 'string') continue
    const clean = rec.text.replace(/\s+/g, ' ').trim()
    if (clean.length < 8 || clean.length > 160) continue
    const scope: 'global' | 'workspace' = hasWorkspace && rec.scope === 'workspace' ? 'workspace' : 'global'
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ text: clean, scope, tags: parseTags(rec.tags) })
    if (out.length >= MAX_ITEMS_PER_TURN) break
  }
  return out
}

/** 跑一次 LLM 提炼并落库；`complete` 抛错会向上传播给调用方的异步 catch。 */
export async function runLlmMemoryExtraction(
  deps: LlmMemoryExtractDeps,
  input: {
    workspaceId?: string
    messages: Array<{ role: string; content: string }>
  },
): Promise<{ extracted: number; texts: string[] }> {
  const workspaceId = typeof input.workspaceId === 'string' && input.workspaceId.trim().length > 0 ? input.workspaceId.trim() : undefined
  let existing: Array<{ text: string; scope: string }> = []
  try {
    existing = deps.listExisting()
  } catch {
    existing = []
  }
  const { system, user } = buildLlmMemoryExtractPrompt(input.messages, existing, workspaceId !== undefined)
  const reply = await deps.complete(
    [{ role: 'user', content: user }],
    system,
    { maxOutputTokens: 1200, timeoutMs: 30_000 },
  )
  const candidates = parseLlmMemoryCandidates(reply, workspaceId !== undefined)
  const saved: string[] = []
  for (const c of candidates) {
    try {
      deps.remember({
        text: c.text,
        scope: c.scope,
        ...(c.scope === 'workspace' && workspaceId !== undefined ? { scopeId: workspaceId } : {}),
        tags: ['auto-llm', ...c.tags].slice(0, 5),
        source: 'auto-llm',
        untrusted: true,
        weight: 1,
      })
      saved.push(c.text)
    } catch {
      /* 单条落库失败跳过 */
    }
  }
  return { extracted: saved.length, texts: saved }
}
