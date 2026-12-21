/**
 * workflow 域：工件定义与运行记录。
 *
 * 对齐 alpha 的 routes_workflows.py：
 *   - 定义存 `data/workflows.json`（与磁盘 YAML 同构）；
 *   - `validate` 是 dry-run 校验，不落盘；
 *   - `run` 执行并记一条运行记录，事件交给总线。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { ensureDataDir } from '../store/paths.js'
import { parseWorkflow, specView, validate, WorkflowError, type WorkflowNode, type WorkflowSpec } from '../workflow/artifacts.js'
import { WorkflowEngine, type LlmRunner, type RunEvent, type ToolRunner } from '../workflow/engine.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'

export interface WorkflowRecord {
  id: string
  name: string
  version: string
  description: string
  tags: string[]
  inputs: unknown[]
  nodes: unknown[]
  outputs: string[]
  source: string
  fingerprint: string
  created_at: number
  updated_at: number
}

export interface WorkflowRunRecord {
  runId: string
  workflowId: string
  sessionId: string
  status: string
  inputs: Record<string, unknown>
  outputs: Record<string, unknown>
  nodes: Record<string, { status: string; output?: unknown; error?: string; attempts: number }>
  error: string
  created_at: number
  finished_at: number
}

export interface WorkflowServiceOptions {
  tools: ToolRunner
  llm: LlmRunner
  /** 事件出口（默认打印）。 */
  onEvent?: (event: RunEvent, workflowId: string) => void
  /** checkpoint 决策等待（接线 PlanService 审批；不传则用节点默认决策）。 */
  waitForDecision?: (runId: string, node: WorkflowNode) => Promise<string>
}

/** 内存里保留的运行记录上限（与落盘切片一致）。 */
const MAX_RUN_RECORDS = 200

export class WorkflowService {
  private readonly file = path.join(ensureDataDir(), 'workflows.json')
  private readonly runFile = path.join(ensureDataDir(), 'workflow-runs.json')
  private records: WorkflowRecord[] = []
  private runs: WorkflowRunRecord[] = []
  private engine: WorkflowEngine

  constructor(private readonly options: WorkflowServiceOptions) {
    this.load()
    this.engine = new WorkflowEngine({
      tools: options.tools,
      llm: options.llm,
      onEvent: (event) => options.onEvent?.(event, ''),
      waitForDecision: options.waitForDecision,
    })
  }

  private load(): void {
    try {
      this.records = (JSON.parse(fs.readFileSync(this.file, 'utf8')) as { workflows?: WorkflowRecord[] }).workflows ?? []
    } catch {
      this.records = []
    }
    try {
      this.runs = ((JSON.parse(fs.readFileSync(this.runFile, 'utf8')) as { runs?: WorkflowRunRecord[] }).runs ?? []).slice(-MAX_RUN_RECORDS)
    } catch {
      this.runs = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(this.file, JSON.stringify({ workflows: this.records }), 'workflows')
  }

  private persistRuns(): void {
    safeAtomicWriteFileSync(
      this.runFile,
      JSON.stringify({ runs: this.runs.slice(-200) }),
      'workflow-runs',
    )
  }

  /** 解析 + 校验 + 指纹，不落盘。 */
  validateDefinition(raw: Record<string, unknown>): { ok: boolean; spec?: ReturnType<typeof specView>; error?: string } {
    try {
      const spec = parseWorkflow(raw)
      validate(spec)
      return { ok: true, spec: { ...specView(spec), fingerprint: fingerprintOf(spec) } }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, error: error instanceof WorkflowError ? message : `工件定义无效：${message}` }
    }
  }

  list(): Array<Record<string, unknown>> {
    return this.records.map((record) => ({ ...specView(recordToSpec(record)), fingerprint: record.fingerprint }))
  }

  get(id: string): Record<string, unknown> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`工作流「${id}」不存在`)
    return { ...specView(recordToSpec(record)), fingerprint: record.fingerprint }
  }

  save(raw: Record<string, unknown>, overwrite = false): Record<string, unknown> {
    const spec = parseWorkflow(raw)
    validate(spec)
    const existing = this.records.find((item) => item.id === spec.id)
    if (existing !== undefined && !overwrite) {
      throw new Error(`工作流「${spec.id}」已存在；需要覆盖请传 overwrite`)
    }
    const now = Date.now() / 1000
    const record: WorkflowRecord = {
      id: spec.id,
      name: spec.name,
      version: spec.version,
      description: spec.description,
      tags: spec.tags,
      inputs: spec.inputs,
      nodes: spec.nodes.map((node) => ({ ...node })) as unknown[],
      outputs: spec.outputs,
      source: spec.source,
      fingerprint: fingerprintOf(spec),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    }
    if (existing !== undefined) Object.assign(existing, record)
    else this.records.push(record)
    this.persist()
    return { ...specView(recordToSpec(record)), fingerprint: record.fingerprint }
  }

  remove(id: string): { deleted: true } {
    const index = this.records.findIndex((item) => item.id === id)
    if (index < 0) throw new Error(`工作流「${id}」不存在`)
    this.records.splice(index, 1)
    this.persist()
    return { deleted: true }
  }

  /** 运行工作流：执行引擎跑一遍并落运行记录。 */
  async run(id: string, inputs: Record<string, unknown>, sessionId = '', signal?: AbortSignal): Promise<WorkflowRunRecord> {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`工作流「${id}」不存在`)
    const spec = recordToSpec(record)
    const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const run: WorkflowRunRecord = {
      runId,
      workflowId: id,
      sessionId,
      status: 'running',
      inputs,
      outputs: {},
      nodes: {},
      error: '',
      created_at: Date.now() / 1000,
      finished_at: 0,
    }
    this.runs.push(run)
    if (this.runs.length > MAX_RUN_RECORDS) this.runs.splice(0, this.runs.length - MAX_RUN_RECORDS)
    this.persistRuns()
    try {
      const result = await this.engine.run(spec, inputs, runId, signal)
      run.status = result.status
      run.outputs = result.outputs
      run.nodes = result.nodes
      run.error = result.error ?? ''
    } catch (error) {
      run.status = signal?.aborted === true ? 'cancelled' : 'failed'
      run.error = error instanceof Error ? error.message : String(error)
    }
    run.finished_at = Date.now() / 1000
    this.persistRuns()
    return run
  }

  listRuns(workflowId?: string): { runs: WorkflowRunRecord[]; total: number } {
    const runs = this.runs
      .filter((run) => workflowId === undefined || run.workflowId === workflowId)
      .sort((a, b) => b.created_at - a.created_at)
    return { runs, total: runs.length }
  }

  getRun(runId: string): WorkflowRunRecord {
    const run = this.runs.find((item) => item.runId === runId)
    if (run === undefined) throw new Error(`运行记录「${runId}」不存在`)
    return run
  }
}

/** 记录 → 规格（节点已存为普通对象，直接透传）。 */
function recordToSpec(record: WorkflowRecord): WorkflowSpec {
  return {
    id: record.id,
    name: record.name,
    version: record.version,
    description: record.description,
    tags: record.tags,
    inputs: record.inputs as WorkflowSpec['inputs'],
    nodes: record.nodes as WorkflowSpec['nodes'],
    outputs: record.outputs,
    source: record.source,
  }
}

/** 内容指纹（sha256 前 16 位），用于变更检测。 */
function fingerprintOf(spec: WorkflowSpec): string {
  const payload = JSON.stringify({
    id: spec.id,
    name: spec.name,
    version: spec.version,
    description: spec.description,
    tags: spec.tags,
    inputs: spec.inputs,
    nodes: spec.nodes,
    outputs: spec.outputs,
  })
  return sha256Hex(payload).slice(0, 16)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
