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
import { runWithAccessModeSession } from './toolPermissions.js'
import type { TaskCenter } from './taskCenter.js'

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
  /** 历史版本（P5-14）：保存前的节点快照。 */
  history: Array<{ version: string; nodes: unknown[]; saved_at: number }>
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
  /** 持久化 checkpoint（P5-04）：最近一次节点层完成时的状态。 */
  checkpoint?: { savedAt: number }
}

export interface WorkflowServiceOptions {
  tools: ToolRunner
  llm: LlmRunner
  /** 事件出口（默认打印）。 */
  onEvent?: (event: RunEvent, workflowId: string) => void
  /** checkpoint 决策等待（接线 PlanService 审批；不传则用节点默认决策）。 */
  waitForDecision?: (runId: string, node: WorkflowNode) => Promise<string>
  /** 变量 / secret（P5-06）。 */
  secrets?: Record<string, string>
  /** 工作流允许清单（P5-13）；返回 false 拒绝运行。 */
  isAllowed?: (workflowId: string) => boolean
  /** subagent 节点（P5-02）。 */
  runSubagent?: (input: {
    runId: string
    nodeId: string
    prompt: string
    role?: string
    tools?: string[]
    /** P1-22：节点超时 / 取消时中止子智能体。 */
    signal?: AbortSignal
  }) => Promise<unknown>
  /** subworkflow 节点（P5-02）。 */
  runSubworkflow?: (input: {
    runId: string
    nodeId: string
    id: string
    inputs: Record<string, unknown>
    /** P1-22：节点超时 / 取消时中止子工作流。 */
    signal?: AbortSignal
  }) => Promise<unknown>
}

/** 内存里保留的运行记录上限（与落盘切片一致）。 */
const MAX_RUN_RECORDS = 200

export class WorkflowService {
  private readonly file = path.join(ensureDataDir(), 'workflows.json')
  private readonly runFile = path.join(ensureDataDir(), 'workflow-runs.json')
  private records: WorkflowRecord[] = []
  private runs: WorkflowRunRecord[] = []
  private engine: WorkflowEngine
  /** 正在运行的记录（onProgress / onEvent 按 runId 归属）。 */
  private readonly activeRuns = new Map<string, WorkflowRunRecord>()
  /** P2-7：任务中心（可选；由 index.ts 注入）。 */
  private taskCenter: TaskCenter | undefined

  setTaskCenter(center: TaskCenter): void {
    this.taskCenter = center
  }
  /** 运行事件日志（P5-12 回放）。 */
  private readonly runEvents = new Map<string, RunEvent[]>()

  constructor(private readonly options: WorkflowServiceOptions) {
    this.load()
    this.engine = new WorkflowEngine({
      tools: options.tools,
      llm: options.llm,
      onEvent: (event) => {
        options.onEvent?.(event, '')
        const runId = typeof event.data?.runId === 'string' ? event.data.runId : ''
        if (runId.length === 0) return
        const log = this.runEvents.get(runId) ?? []
        log.push(event)
        if (log.length > 500) log.splice(0, log.length - 500)
        this.runEvents.set(runId, log)
      },
      waitForDecision: options.waitForDecision,
      secrets: options.secrets,
      runSubagent: options.runSubagent,
      runSubworkflow: options.runSubworkflow,
      onProgress: (state) => {
        const run = this.activeRuns.get(state.runId)
        if (run === undefined) return
        run.nodes = state.nodes
        run.outputs = state.outputs
        run.checkpoint = { savedAt: Date.now() }
        this.persistRuns()
      },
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
      history: existing?.history ?? [],
    }
    if (existing !== undefined) {
      // 保存前把旧版本压进历史（最多 20 份）。
      existing.history = [
        ...(existing.history ?? []),
        { version: existing.version, nodes: existing.nodes, saved_at: now },
      ].slice(-20)
      Object.assign(existing, record)
    } else {
      record.history = []
      this.records.push(record)
    }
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

  /** 历史版本（P5-14）。 */
  history(id: string): { history: WorkflowRecord['history'] } {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`工作流「${id}」不存在`)
    return { history: [...(record.history ?? [])] }
  }

  /** 回滚到某个历史版本（P5-14）。 */
  rollback(id: string, version: string): { workflow: Record<string, unknown> } {
    const record = this.records.find((item) => item.id === id)
    if (record === undefined) throw new Error(`工作流「${id}」不存在`)
    const target = (record.history ?? []).find((item) => item.version === version)
    if (target === undefined) throw new Error(`工作流「${id}」没有版本 ${version}`)
    // 当前版本也压进历史，避免回滚丢失。
    record.history = [
      ...(record.history ?? []),
      { version: record.version, nodes: record.nodes, saved_at: Date.now() / 1000 },
    ].slice(-20)
    record.version = target.version
    record.nodes = target.nodes
    record.fingerprint = fingerprintOf(recordToSpec(record))
    record.updated_at = Date.now() / 1000
    this.persist()
    return { workflow: { ...specView(recordToSpec(record)), fingerprint: record.fingerprint } }
  }

  /** 运行工作流：执行引擎跑一遍并落运行记录。 */
  async run(id: string, inputs: Record<string, unknown>, sessionId = '', signal?: AbortSignal): Promise<WorkflowRunRecord> {
    if (this.options.isAllowed !== undefined && !this.options.isAllowed(id)) {
      throw new Error(`工作流「${id}」不在允许清单内`)
    }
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
    this.activeRuns.set(runId, run)
    // P2-7：任务中心登记工作流运行。
    this.taskCenter?.upsert({
      id: `workflow:${runId}`,
      kind: 'workflow',
      refId: runId,
      ...(sessionId.length > 0 ? { sessionId } : {}),
      title: `工作流 ${id}`,
      status: 'running',
    })
    try {
      // P0-7：工作流节点里的 write / exec 工具需要会话上下文才能过执行闸门。
      // 之前引擎直接 registry.run，ALS 里没有 sessionId，写类工具一律被判
      // 「需要审批」而失败。用发起工作流的会话包裹整次运行。
      const result = await (run.sessionId.length > 0
        ? runWithAccessModeSession(run.sessionId, () => this.engine.run(spec, inputs, runId, signal))
        : this.engine.run(spec, inputs, runId, signal))
      run.status = result.status
      run.outputs = result.outputs
      run.nodes = result.nodes
      run.error = result.error ?? ''
    } catch (error) {
      run.status = signal?.aborted === true ? 'cancelled' : 'failed'
      run.error = error instanceof Error ? error.message : String(error)
    } finally {
      this.activeRuns.delete(runId)
      // P5-6：失败 / 取消时也要把已完成的节点落盘，否则 resume 只能从头跑。
      run.checkpoint = { savedAt: Date.now() }
      this.persistRuns()
    }
    run.finished_at = Date.now() / 1000
    this.persistRuns()
    this.taskCenter?.upsert({
      id: `workflow:${runId}`,
      kind: 'workflow',
      refId: runId,
      ...(run.sessionId.length > 0 ? { sessionId: run.sessionId } : {}),
      title: `工作流 ${run.workflowId}`,
      status: run.status === 'finished' ? 'completed' : run.status === 'cancelled' ? 'cancelled' : 'failed',
      ...(run.error.length > 0 ? { error: run.error } : {}),
    })
    return run
  }

  /** 运行事件日志（P5-12 回放）。 */
  events(runId: string): { events: RunEvent[] } {
    return { events: [...(this.runEvents.get(runId) ?? [])] }
  }

  /** 从 checkpoint 恢复运行（P5-04）。 */
  async resume(runId: string, signal?: AbortSignal): Promise<WorkflowRunRecord> {
    const run = this.runs.find((item) => item.runId === runId)
    if (run === undefined) throw new Error(`运行记录「${runId}」不存在`)
    if (run.status === 'finished') return run
    // P5-6：同一个 run 正在执行时不能重复继续，否则两个引擎实例会同时写
    // 同一批节点（重复副作用 / checkpoint 互相覆盖）。
    if (this.activeRuns.has(runId)) {
      throw new Error(`运行「${runId}」正在执行中，不能重复继续`)
    }
    const record = this.records.find((item) => item.id === run.workflowId)
    if (record === undefined) throw new Error(`工作流「${run.workflowId}」不存在`)
    const spec = recordToSpec(record)
    run.status = 'running'
    run.error = ''
    this.persistRuns()
    this.activeRuns.set(runId, run)
    try {
      const result = await (run.sessionId.length > 0
        ? runWithAccessModeSession(run.sessionId, () => this.engine.run(spec, run.inputs, runId, signal, {
            nodes: run.nodes,
            outputs: run.outputs,
          }))
        : this.engine.run(spec, run.inputs, runId, signal, {
            nodes: run.nodes,
            outputs: run.outputs,
          }))
      run.status = result.status
      run.outputs = result.outputs
      run.nodes = result.nodes
      run.error = result.error ?? ''
    } catch (error) {
      run.status = signal?.aborted === true ? 'cancelled' : 'failed'
      run.error = error instanceof Error ? error.message : String(error)
    } finally {
      this.activeRuns.delete(runId)
      // P5-6：resume 结束也要刷新 checkpoint（已完成节点可能变多）。
      run.checkpoint = { savedAt: Date.now() }
      this.persistRuns()
    }
    run.finished_at = Date.now() / 1000
    this.persistRuns()
    this.taskCenter?.upsert({
      id: `workflow:${runId}`,
      kind: 'workflow',
      refId: runId,
      ...(run.sessionId.length > 0 ? { sessionId: run.sessionId } : {}),
      title: `工作流 ${run.workflowId}`,
      status: run.status === 'finished' ? 'completed' : run.status === 'cancelled' ? 'cancelled' : 'failed',
      ...(run.error.length > 0 ? { error: run.error } : {}),
    })
    return run
  }

  /**
   * P5-6：checkpoint 摘要。UI / 运维面板用它显示「已完成 / 待执行 / 失败」
   * 节点，决定是否可以安全地 resume。
   */
  checkpoint(runId: string): {
    runId: string
    workflowId: string
    status: string
    savedAt: number
    total: number
    completed: string[]
    pending: string[]
    failed: string[]
  } {
    const run = this.runs.find((item) => item.runId === runId)
    if (run === undefined) throw new Error(`运行记录「${runId}」不存在`)
    const record = this.records.find((item) => item.id === run.workflowId)
    const declared = Array.isArray(record?.nodes)
      ? (record.nodes as Array<{ id?: unknown }>).map((node) => (typeof node.id === 'string' ? node.id : '')).filter((id) => id.length > 0)
      : []
    const completed: string[] = []
    const pending: string[] = []
    const failed: string[] = []
    for (const [id, state] of Object.entries(run.nodes)) {
      if (state.status === 'finished') completed.push(id)
      else if (state.status === 'failed' || state.status === 'error') failed.push(id)
      else pending.push(id)
    }
    for (const id of declared) {
      if (run.nodes[id] === undefined) pending.push(id)
    }
    return {
      runId,
      workflowId: run.workflowId,
      status: run.status,
      savedAt: run.checkpoint?.savedAt ?? 0,
      total: declared.length > 0 ? declared.length : Object.keys(run.nodes).length,
      completed,
      pending,
      failed,
    }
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
