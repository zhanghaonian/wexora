/**
 * 工作流执行引擎。
 *
 * 对齐 alpha 的 workflow/engine.py：按依赖分层、同层并发，节点产出写在
 * `nodes.<id>.output`，供后续节点用 `{{ }}` 引用。
 *
 * 支持的节点：tool / llm / branch / present / wait / http / foreach / loop /
 * parallel / checkpoint / subagent / subworkflow。
 * 失败按 optional 决定跳过还是中断；retry 按次数退避重试。
 */
import { evaluateCondition, interpolateDeep, type Scope } from './expr.js'
import { nodeLayers, type WorkflowNode, type WorkflowSpec } from './artifacts.js'

export interface ToolRunner {
  run(name: string, args: Record<string, unknown>): Promise<{ output?: unknown; content?: string }>
}

export interface LlmRunner {
  chat(messages: Array<{ role: string; content: string }>, system?: string): Promise<string>
}

export interface RunEvent {
  type: 'node/start' | 'node/finish' | 'node/error' | 'node/skip' | 'run/finish'
  nodeId?: string
  data?: Record<string, unknown>
}

export interface RunResult {
  runId: string
  status: 'finished' | 'failed' | 'cancelled'
  outputs: Record<string, unknown>
  nodes: Record<string, { status: string; output?: unknown; error?: string; attempts: number }>
  error?: string
}

interface NodeState {
  status: string
  output?: unknown
  error?: string
  attempts: number
}

export interface EngineOptions {
  tools: ToolRunner
  llm: LlmRunner
  onEvent?: (event: RunEvent) => void
  /** 单节点超时（毫秒）。 */
  nodeTimeoutMs?: number
  /** checkpoint 的等待实现；不传则用 default_decision。 */
  waitForDecision?: (runId: string, node: WorkflowNode) => Promise<string>
  /** 同层 / parallel 节点的最大并发数（默认 4，防止 fan-out 打满资源）。 */
  maxParallel?: number
  /** subagent 节点：派发子智能体（P5-02）。 */
  runSubagent?: (input: {
    runId: string
    nodeId: string
    prompt: string
    role?: string
    tools?: string[]
    /** P1-22：节点超时 / 取消时中止子智能体。 */
    signal?: AbortSignal
  }) => Promise<unknown>
  /** subworkflow 节点：运行另一个工作流（P5-02）。 */
  runSubworkflow?: (input: {
    runId: string
    nodeId: string
    id: string
    inputs: Record<string, unknown>
    /** P1-22：节点超时 / 取消时中止子工作流。 */
    signal?: AbortSignal
  }) => Promise<unknown>
  /** 每层节点完成后的进度回调（P5-04 持久化 checkpoint）。 */
  onProgress?: (state: {
    runId: string
    nodes: Record<string, { status: string; output?: unknown; error?: string; attempts: number }>
    outputs: Record<string, unknown>
  }) => void
  /** 变量 / secret（P5-06）：节点里用 `{{secrets.KEY}}` 引用。 */
  secrets?: Record<string, string>
}

export class WorkflowEngine {
  constructor(private readonly options: EngineOptions) {}

  /** 有界并发 map：用信号量把同层节点并发压在 maxParallel 以内。 */
  private async mapLimited<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
    const limit = Math.max(1, this.options.maxParallel ?? 4)
    const results = new Array<R>(items.length)
    let cursor = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = cursor++
        if (index >= items.length) return
        results[index] = await fn(items[index] as T)
      }
    })
    await Promise.all(workers)
    return results
  }

  async run(
    spec: WorkflowSpec,
    inputs: Record<string, unknown>,
    runId: string,
    signal?: AbortSignal,
    resume?: {
      nodes?: Record<string, { status: string; output?: unknown; error?: string; attempts: number }>
      outputs?: Record<string, unknown>
    },
  ): Promise<RunResult> {
    const scope: Scope = {
      inputs: { ...inputs },
      nodes: {} as Record<string, unknown>,
      secrets: { ...(this.options.secrets ?? {}) },
    }
    // 恢复：把已完成节点的输出放回 scope，后续节点可以直接引用。
    for (const [id, output] of Object.entries(resume?.outputs ?? {})) {
      ;(scope.nodes as Record<string, unknown>)[id] = { output }
    }
    const nodeState = new Map<string, { status: string; output?: unknown; error?: string; attempts: number }>(
      Object.entries(resume?.nodes ?? {}),
    )
    const outputs: Record<string, unknown> = { ...(resume?.outputs ?? {}) }
    let failed = false
    let cancelled = false
    let errorMessage = ''

    const layers = nodeLayers(spec.nodes)
    // 被分支跳过 / 因可选失败跳过的节点集合：后代必须一起跳过，
    // 否则 branch → A → C 里 A 跳过了 C 仍会执行（控制流错误）。
    const skippedNodes = new Set<string>()
    for (const layer of layers) {
      if (failed) break
      // 用户点「停止」：不再启动新的一层节点。已经在跑的节点由各自的
      // 超时 / 工具取消信号收束（引擎不强行杀进程，避免半截副作用）。
      if (signal?.aborted === true) {
        cancelled = true
        errorMessage = 'workflow cancelled by user'
        break
      }
      // 恢复运行：已 finished 的节点不再执行。
      const pending = layer.filter((id) => nodeState.get(id)?.status !== 'finished')
      if (pending.length === 0) continue
      const results = await this.mapLimited(
        pending,
        (id) => this.runNode(findNode(spec.nodes, id), spec, scope, nodeState, runId, skippedNodes, signal),
      )
      for (const result of results) {
        if (result.error !== undefined && !result.optional) {
          failed = true
          errorMessage = result.error
          break
        }
      }
      this.options.onProgress?.({
        runId,
        nodes: Object.fromEntries(nodeState.entries()),
        outputs: { ...outputs, ...Object.fromEntries([...nodeState.entries()].filter(([, s]) => s.output !== undefined).map(([id, s]) => [id, s.output])) },
      })
    }

    const nodeIds = spec.outputs.length > 0 ? spec.outputs : spec.nodes.map((node) => node.id)
    for (const id of nodeIds) {
      const state = nodeState.get(id)
      if (state?.output !== undefined) outputs[id] = state.output
    }
    const status = cancelled ? 'cancelled' : failed ? 'failed' : 'finished'
    this.emit({ type: 'run/finish', data: { runId, status } })
    return {
      runId,
      status,
      outputs,
      nodes: Object.fromEntries(nodeState.entries()),
      ...(failed || cancelled ? { error: errorMessage } : {}),
    }
  }

  private async runNode(
    node: WorkflowNode,
    spec: WorkflowSpec,
    scope: Scope,
    nodeState: Map<string, { status: string; output?: unknown; error?: string; attempts: number }>,
    runId: string,
    skippedNodes: Set<string>,
    signal?: AbortSignal,
  ): Promise<{ error?: string; optional: boolean; skipped?: boolean }> {
    // 上游任一节点已被跳过：后代一并跳过（skipped 沿依赖图传递）。
    if (node.depends_on.some((depId) => skippedNodes.has(depId))) {
      nodeState.set(node.id, { status: 'skipped', output: undefined, error: '', attempts: 0 })
      skippedNodes.add(node.id)
      this.emit({ type: 'node/skip', nodeId: node.id, data: { runId, reason: 'upstream-skipped' } })
      return { optional: node.optional, skipped: true }
    }
    // branch 控制流：只有 branch 的 next 指向的节点才执行，其余同层分支跳过。
    for (const depId of node.depends_on) {
      const depState = nodeState.get(depId)
      if (depState?.status !== 'finished') continue
      const depNode = findNode(spec.nodes, depId)
      if (depNode.type !== 'branch') continue
      const next = (depState.output as { next?: string } | null)?.next
      if (next !== undefined && next !== node.id) {
        nodeState.set(node.id, { status: 'skipped', output: undefined, error: '', attempts: 0 })
        skippedNodes.add(node.id)
        this.emit({ type: 'node/skip', nodeId: node.id, data: { runId, reason: 'branch' } })
        return { optional: node.optional, skipped: true }
      }
    }
    this.emit({ type: 'node/start', nodeId: node.id, data: { runId } })
    const state: NodeState = { status: 'running', output: undefined, error: '', attempts: 0 }
    nodeState.set(node.id, state)
    let attempts = 0
    for (;;) {
      attempts += 1
      state.attempts = attempts
      try {
        const output = await this.executeNode(node, scope, runId)
        state.status = 'finished'
        state.output = output
        ;(scope.nodes as Record<string, unknown>)[node.id] = { output }
        this.emit({ type: 'node/finish', nodeId: node.id, data: { runId, output } })
        return { optional: node.optional }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        state.error = message
        if (attempts <= node.retry) {
          if (node.retry_delay_ms > 0) {
            await sleep(node.retry_delay_ms * attempts)
          }
          continue
        }
        state.status = node.optional ? 'skipped' : 'failed'
        // 可选节点失败跳过后，其后代也应跳过而不是带着空依赖继续执行。
        if (node.optional) skippedNodes.add(node.id)
        this.emit({ type: node.optional ? 'node/skip' : 'node/error', nodeId: node.id, data: { runId, error: message } })
        return { error: node.optional ? undefined : message, optional: node.optional, skipped: node.optional }
      }
    }
  }

  private async executeNode(node: WorkflowNode, scope: Scope, runId: string): Promise<unknown> {
    switch (node.type) {
      case 'tool': {
        const args = interpolateDeep(node.args, scope) as Record<string, unknown>
        const result = await withTimeout(this.options.tools.run(node.tool, args), this.options.nodeTimeoutMs)
        return result.output ?? result.content ?? null
      }
      case 'llm': {
        const prompt = interpolateDeep(node.prompt, scope)
        const system = node.system.length > 0 ? String(interpolateDeep(node.system, scope)) : undefined
        const text = await withTimeout(
          this.options.llm.chat([{ role: 'user', content: String(prompt) }], system),
          this.options.nodeTimeoutMs,
        )
        return text
      }
      case 'branch': {
        for (const item of node.cases) {
          const hit = evaluateCondition(item.when, scope)
          if (hit) return { next: item.next }
        }
        return { next: node.default_next }
      }
      case 'present': {
        const collected: Record<string, unknown> = {}
        for (const source of node.sources) {
          collected[source] = (scope.nodes as Record<string, unknown>)[source] ?? null
        }
        return collected
      }
      case 'wait': {
        const seconds = Number(interpolateDeep(node.config.seconds ?? 1, scope))
        if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`wait 节点 seconds 非法：${seconds}`)
        if (seconds > 3600) throw new Error('wait 节点超过 3600 秒上限')
        await sleep(seconds * 1000)
        return { waitedSeconds: seconds }
      }
      case 'http': {
        const url = String(interpolateDeep(node.config.url ?? '', scope))
        const method = String(interpolateDeep(node.config.method ?? 'GET', scope)).toUpperCase()
        const body = node.config.body === undefined ? undefined : String(interpolateDeep(node.config.body, scope))
        const headers = (interpolateDeep(node.config.headers ?? {}, scope)) as Record<string, string>
        const response = await fetch(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(this.options.nodeTimeoutMs ?? 60_000),
        })
        const text = await response.text()
        let parsed: unknown = text
        try {
          parsed = JSON.parse(text)
        } catch {
          /* 非 JSON 用文本 */
        }
        return { status: response.status, ok: response.ok, body: parsed }
      }
      case 'foreach':
      case 'loop': {
        const items = interpolateDeep(node.config.items ?? [], scope) as unknown[]
        if (items.length > 1_000) throw new Error(`foreach/loop 迭代次数超过 1000 上限：${items.length}`)
        const asVar = String(node.config.as_var ?? 'item')
        const collected: unknown[] = []
        for (const item of items) {
          const localScope: Scope = { ...scope, [asVar]: item }
          for (const child of node.body) {
            const output = await this.executeNodeInScope(child, localScope, runId)
            collected.push(output)
          }
        }
        return collected
      }
      case 'parallel': {
        const results = await this.mapLimited(node.body, (child) => this.executeNodeInScope(child, scope, runId))
        return results
      }
      case 'checkpoint': {
        const decision = this.options.waitForDecision
          ? await this.options.waitForDecision(runId, node)
          : node.default_decision
        const approveIds = node.options.filter((option) => option.kind === 'approve').map((option) => option.id)
        const approved = approveIds.length > 0 ? approveIds.includes(decision) : node.options[0]?.id === decision
        if (!approved && node.on_reject === 'fail') {
          throw new Error(`checkpoint ${node.id} 被驳回：${decision}`)
        }
        return { decision, approved }
      }
      case 'subagent': {
        if (this.options.runSubagent === undefined) {
          return { skipped: true, reason: 'subagent 节点未接线' }
        }
        const prompt = String(interpolateDeep(node.config.prompt ?? '', scope))
        const role = typeof node.config.role === 'string' ? String(interpolateDeep(node.config.role, scope)) : undefined
        const tools = Array.isArray(node.config.tools)
          ? node.config.tools.filter((item): item is string => typeof item === 'string')
          : undefined
        const controller = new AbortController()
        return withTimeout(
          this.options.runSubagent({
            runId,
            nodeId: node.id,
            prompt,
            ...(role === undefined ? {} : { role }),
            ...(tools === undefined ? {} : { tools }),
            signal: controller.signal,
          }),
          this.options.nodeTimeoutMs,
          () => controller.abort(),
        )
      }
      case 'subworkflow': {
        if (this.options.runSubworkflow === undefined) {
          return { skipped: true, reason: 'subworkflow 节点未接线' }
        }
        const controller = new AbortController()
        return withTimeout(
          this.options.runSubworkflow({
            runId,
            nodeId: node.id,
            id: String(interpolateDeep(node.config.id ?? '', scope)),
            inputs: interpolateDeep(node.config.inputs ?? {}, scope) as Record<string, unknown>,
            signal: controller.signal,
          }),
          this.options.nodeTimeoutMs,
          () => controller.abort(),
        )
      }
      default:
        throw new Error(`未知节点类型：${node.type}`)
    }
  }

  /** 在给定作用域里跑内联子节点（foreach/parallel 用）。 */
  private async executeNodeInScope(node: WorkflowNode, scope: Scope, runId: string): Promise<unknown> {
    const state: NodeState = { status: 'running', output: undefined, error: '', attempts: 1 }
    try {
      const output = await this.executeNode(node, scope, runId)
      state.status = 'finished'
      state.output = output
      return output
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      state.status = node.optional ? 'skipped' : 'failed'
      state.error = message
      if (node.optional) return null
      throw error
    }
  }

  private emit(event: RunEvent): void {
    this.options.onEvent?.(event)
  }
}

function findNode(nodes: WorkflowNode[], id: string): WorkflowNode {
  const found = nodes.find((node) => node.id === id)
  if (found === undefined) throw new Error(`节点不存在：${id}`)
  return found
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, onTimeout?: () => void): Promise<T> {
  if (timeoutMs === undefined) return promise
  return new Promise<T>((resolve, reject) => {
    // P1-22：超时不仅 reject，还要通知调用方中止底层操作（子智能体 /
    // 子工作流），否则它们会在工作流继续后继续写文件。
    const timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error(`节点执行超时（${timeoutMs}ms）`))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
