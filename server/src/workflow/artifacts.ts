/**
 * 工作流工件（WorkflowSpec / WorkflowNode）的解析与校验。
 *
 * 对齐 alpha 的 workflow/artifacts.py：YAML/JSON 同构的节点图，按 depends_on
 * 拓扑分层（同层可并发）。这里做宽松解析 + 关键校验，坏工件给出可读错误。
 */

export interface WorkflowInput {
  name: string
  description: string
  required: boolean
  default: unknown
}

export interface WorkflowBranchCase {
  when: string
  next: string
}

export interface WorkflowCheckpointOption {
  id: string
  label: string
  kind: string
}

export interface WorkflowNode {
  id: string
  type: string
  title: string
  tool: string
  capability: string
  args: Record<string, unknown>
  depends_on: string[]
  sources: string[]
  optional: boolean
  retry: number
  retry_delay_ms: number
  prompt: string
  system: string
  cases: WorkflowBranchCase[]
  default_next: string
  task: string
  instructions: string
  tools: string[]
  max_turns: number
  fork: boolean
  options: WorkflowCheckpointOption[]
  on_reject: string
  on_timeout: string
  allow_default: boolean
  default_decision: string
  timeout_secs: number
  filename: string
  config: Record<string, unknown>
  body: WorkflowNode[]
}

export interface WorkflowSpec {
  id: string
  name: string
  version: string
  description: string
  tags: string[]
  inputs: WorkflowInput[]
  nodes: WorkflowNode[]
  outputs: string[]
  source: string
}

export const NODE_TYPES = [
  'tool', 'llm', 'branch', 'present', 'subagent', 'checkpoint',
  'foreach', 'loop', 'parallel', 'http', 'wait', 'subworkflow',
] as const

export class WorkflowError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkflowError'
  }
}

/** B-2：checkpoint 闸门超时/无人工通道时的策略。默认 fail（fail-closed）。 */
export const CHECKPOINT_TIMEOUT_POLICIES = ['fail', 'reject', 'default'] as const

export type CheckpointTimeoutPolicy = (typeof CHECKPOINT_TIMEOUT_POLICIES)[number]

/** 从任意 JSON/对象解析工件（宽松：缺字段给默认）。 */
export function parseWorkflow(raw: Record<string, unknown>): WorkflowSpec {
  if (typeof raw !== 'object' || raw === null) throw new WorkflowError('工件必须是对象')
  const id = String(raw.id ?? '').trim()
  if (id.length === 0) throw new WorkflowError('工件缺少 id')
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : []
  const parsedNodes = nodes.map((item) => parseNode(item))
  const spec: WorkflowSpec = {
    id,
    name: String(raw.name ?? id),
    version: String(raw.version ?? '0.1.0'),
    description: String(raw.description ?? ''),
    tags: asStringTuple(raw.tags),
    inputs: (Array.isArray(raw.inputs) ? raw.inputs : []).map((item) => parseInput(item)),
    nodes: parsedNodes,
    outputs: asStringTuple(raw.outputs),
    source: String(raw.source ?? ''),
  }
  validate(spec)
  return spec
}

function parseInput(raw: unknown): WorkflowInput {
  if (typeof raw !== 'object' || raw === null) throw new WorkflowError('inputs 项必须是对象')
  const record = raw as Record<string, unknown>
  const name = String(record.name ?? '').trim()
  if (name.length === 0) throw new WorkflowError('input 缺少 name')
  return {
    name,
    description: String(record.description ?? ''),
    required: Boolean(record.required ?? false),
    default: record.default ?? null,
  }
}

function parseNode(raw: unknown): WorkflowNode {
  if (typeof raw !== 'object' || raw === null) throw new WorkflowError('节点必须是对象')
  const record = raw as Record<string, unknown>
  const id = String(record.id ?? '').trim()
  if (id.length === 0) throw new WorkflowError('节点缺少 id')
  const type = String(record.type ?? 'tool').trim()
  return {
    id,
    type,
    title: String(record.title ?? id),
    tool: String(record.tool ?? ''),
    capability: String(record.capability ?? ''),
    args: isRecord(record.args) ? { ...record.args } : {},
    depends_on: asStringTuple(record.depends_on),
    sources: asStringTuple(record.sources),
    optional: Boolean(record.optional ?? false),
    retry: asNonNegativeInt(record.retry, `节点 ${id} 的 retry`),
    retry_delay_ms: asNonNegativeInt(record.retry_delay_ms, `节点 ${id} 的 retry_delay_ms`),
    prompt: String(record.prompt ?? ''),
    system: String(record.system ?? ''),
    cases: (Array.isArray(record.cases) ? record.cases : []).map((item) => {
      if (typeof item !== 'object' || item === null) throw new WorkflowError(`节点 ${id} 的 case 必须是对象`)
      const caseRecord = item as Record<string, unknown>
      return { when: String(caseRecord.when ?? ''), next: String(caseRecord.next ?? '') }
    }),
    default_next: String(record.default_next ?? ''),
    task: String(record.task ?? ''),
    instructions: String(record.instructions ?? ''),
    tools: asStringTuple(record.tools),
    max_turns: asNonNegativeInt(record.max_turns, `节点 ${id} 的 max_turns`),
    fork: Boolean(record.fork ?? false),
    options: (Array.isArray(record.options) ? record.options : []).map((item) => {
      if (typeof item !== 'object' || item === null) throw new WorkflowError(`节点 ${id} 的 option 必须是对象`)
      const optionRecord = item as Record<string, unknown>
      const optionId = String(optionRecord.id ?? '').trim()
      if (optionId.length === 0) throw new WorkflowError(`节点 ${id} 的 option 缺少 id`)
      return {
        id: optionId,
        label: String(optionRecord.label ?? optionId),
        kind: String(optionRecord.kind ?? ''),
      }
    }),
    on_reject: String(record.on_reject ?? 'fail'),
    // 人工闸门超时/无人工通道时的策略：fail（默认，节点失败）| reject（同驳回）| default（仅 allow_default 时取 default_decision）
    on_timeout: String(record.on_timeout ?? 'fail'),
    allow_default: Boolean(record.allow_default ?? false),
    default_decision: String(record.default_decision ?? ''),
    timeout_secs: asNonNegativeInt(record.timeout_secs, `节点 ${id} 的 timeout_secs`),
    filename: String(record.filename ?? ''),
    config: isRecord(record.config) ? { ...record.config } : {},
    body: (Array.isArray(record.body) ? record.body : []).map((item) => parseNode(item)),
  }
}

/** 校验：id 唯一、依赖存在、branch 目标存在。 */
export function validate(spec: WorkflowSpec): void {
  const ids = new Set<string>()
  const checkNodes = (nodes: WorkflowNode[], prefix: string): void => {
    for (const node of nodes) {
      if (ids.has(node.id)) throw new WorkflowError(`${prefix}节点 id 重复：${node.id}`)
      ids.add(node.id)
      if (!NODE_TYPES.includes(node.type as (typeof NODE_TYPES)[number])) {
        throw new WorkflowError(`节点 ${node.id} 的类型未知：${node.type}`)
      }
      // P4-1：subagent / subworkflow 节点已接线（index.ts 的 runSubagent /
      // runSubworkflow），不再在校验阶段拒绝。
      if (node.type === 'subagent' && node.config.prompt === undefined) {
        throw new WorkflowError(`subagent 节点 ${node.id} 缺少 prompt`)
      }
      if (node.type === 'subworkflow' && (typeof node.config.id !== 'string' || node.config.id.length === 0)) {
        throw new WorkflowError(`subworkflow 节点 ${node.id} 缺少 id`)
      }
      if (node.type === 'tool' && node.tool.length === 0) {
        throw new WorkflowError(`tool 节点 ${node.id} 缺少 tool 名`)
      }
      if (node.type === 'branch' && node.cases.length === 0 && node.default_next.length === 0) {
        throw new WorkflowError(`branch 节点 ${node.id} 没有分支`)
      }
      // B-2：checkpoint 的 on_timeout 只接受 fail / reject / default
      if (node.type === 'checkpoint' && !(CHECKPOINT_TIMEOUT_POLICIES as readonly string[]).includes(node.on_timeout)) {
        throw new WorkflowError(`checkpoint 节点 ${node.id} 的 on_timeout 非法：${node.on_timeout}`)
      }
      if (node.type === 'checkpoint' && node.allow_default && node.default_decision.length === 0) {
        throw new WorkflowError(`checkpoint 节点 ${node.id} 声明 allow_default 但缺少 default_decision`)
      }
      for (const target of [...node.cases.map((item) => item.next), node.default_next]) {
        if (target.length > 0 && !spec.nodes.some((item) => item.id === target)) {
          throw new WorkflowError(`节点 ${node.id} 的分支目标不存在：${target}`)
        }
      }
      checkNodes(node.body, `${node.id}.`)
    }
  }
  checkNodes(spec.nodes, '')
  for (const node of spec.nodes) {
    for (const dep of node.depends_on) {
      if (!ids.has(dep)) throw new WorkflowError(`节点 ${node.id} 依赖不存在的节点：${dep}`)
    }
  }
}

/** 拓扑分层：每层内部互不依赖，可并发执行。 */
export function nodeLayers(nodes: WorkflowNode[]): string[][] {
  const indegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()
  for (const node of nodes) {
    indegree.set(node.id, node.depends_on.length)
    for (const dep of node.depends_on) {
      const list = dependents.get(dep) ?? []
      list.push(node.id)
      dependents.set(dep, list)
    }
  }
  const layers: string[][] = []
  let ready = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id)
  const seen = new Set<string>()
  while (ready.length > 0) {
    layers.push(ready)
    const next: string[] = []
    for (const id of ready) {
      seen.add(id)
      for (const child of dependents.get(id) ?? []) {
        const left = (indegree.get(child) ?? 0) - 1
        indegree.set(child, left)
        if (left === 0 && !seen.has(child)) next.push(child)
      }
    }
    ready = next
  }
  if (seen.size !== nodes.length) {
    throw new WorkflowError('工作流存在循环依赖，无法分层')
  }
  return layers
}

/** 工件的对外视图（与 alpha to_dict 同形的主要字段）。 */
export function specView(spec: WorkflowSpec): Record<string, unknown> {
  return {
    id: spec.id,
    name: spec.name,
    version: spec.version,
    description: spec.description,
    tags: spec.tags,
    inputs: spec.inputs,
    nodes: spec.nodes.map(nodeView),
    outputs: spec.outputs.length > 0 ? spec.outputs : spec.nodes.map((node) => node.id),
    source: spec.source,
    layers: nodeLayers(spec.nodes),
  }
}

function nodeView(node: WorkflowNode): Record<string, unknown> {
  return {
    id: node.id,
    type: node.type,
    title: node.title,
    tool: node.tool,
    capability: node.capability,
    args: node.args,
    depends_on: node.depends_on,
    sources: node.sources,
    optional: node.optional,
    retry: node.retry,
    retry_delay_ms: node.retry_delay_ms,
    prompt: node.prompt,
    system: node.system,
    cases: node.cases,
    default_next: node.default_next,
    task: node.task,
    instructions: node.instructions,
    tools: node.tools,
    max_turns: node.max_turns,
    fork: node.fork,
    options: node.options,
    on_reject: node.on_reject,
    on_timeout: node.on_timeout,
    allow_default: node.allow_default,
    default_decision: node.default_decision,
    timeout_secs: node.timeout_secs,
    filename: node.filename,
    config: node.config,
    body: node.body.map(nodeView),
  }
}

function asStringTuple(value: unknown): string[] {
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return value.length > 0 ? [value] : []
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter((item) => item.length > 0)
  return []
}

function asNonNegativeInt(value: unknown, label: string): number {
  if (value === null || value === undefined) return 0
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new WorkflowError(`${label} 必须是非负整数`)
  return Math.floor(parsed)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
