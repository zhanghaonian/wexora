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
import os from 'node:os'
import { evaluateCondition, interpolateDeep, type Scope } from './expr.js'
import { nodeLayers, WorkflowError, type WorkflowNode, type WorkflowSpec } from './artifacts.js'
import { isHostAllowed } from '../services/networkPolicy.js'

export interface ToolRunner {
  run(name: string, args: Record<string, unknown>, opts?: { signal?: AbortSignal }): Promise<{ output?: unknown; content?: string }>
}

export interface LlmRunner {
  chat(messages: Array<{ role: string; content: string }>, system?: string, opts?: { signal?: AbortSignal }): Promise<string>
}

export interface RunEvent {
  type: 'node/start' | 'node/finish' | 'node/error' | 'node/skip' | 'node/waiting' | 'run/finish'
  nodeId?: string
  data?: Record<string, unknown>
}

export interface RunResult {
  runId: string
  status: 'finished' | 'failed' | 'cancelled' | 'waiting-decision'
  outputs: Record<string, unknown>
  nodes: Record<string, { status: string; output?: unknown; error?: string; attempts: number }>
  error?: string
  /** B-2：运行被 checkpoint 人工闸门挂起时的位置与原因。 */
  waiting?: { nodeId: string; reason: string; decision?: string }
  /** B-2：未经人工确认就放行的闸门（超时回落默认值）。 */
  autoDecisions?: Array<{ nodeId: string; decision: string; outcome: CheckpointOutcome; reason: string }>
}

/**
 * B-2：checkpoint 闸门的一次解析结果。
 *
 * `outcome` 用来区分「人工真的点了通过」与「超时 / 无人工通道回落到默认值」，
 * 后者必须 fail-closed：不能因为 default_decision 恰好等于某个 approve 选项
 * 就静默放行。
 */
export type CheckpointOutcome = 'approved' | 'rejected' | 'timeout' | 'unavailable'

export interface CheckpointDecision {
  decision: string
  outcome: CheckpointOutcome
  reason?: string
}

/**
 * B-2：checkpoint 需要等待人工、且当前没有可用的人工通道（定时 / 自动触发）。
 * 引擎抛这个错误 → run() 把整个运行置为 `waiting-decision`，而不是取默认值放行。
 */
export class WorkflowSuspension extends Error {
  constructor(
    readonly nodeId: string,
    readonly reason: string,
    readonly decision?: string,
  ) {
    super(`checkpoint ${nodeId} 等待人工决策（${reason}）`)
    this.name = 'WorkflowSuspension'
  }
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
  /**
   * checkpoint 的等待实现。返回值可以是裸字符串（旧契约：选项 id）或
   * `CheckpointDecision`（新契约：带 outcome，能区分通过与超时/回落）。
   * 不传时按 `default_decision` 处理，并视作 `unavailable`（fail-closed）。
   */
  waitForDecision?: (
    runId: string,
    node: WorkflowNode,
    context: { signal: AbortSignal; timeoutMs?: number },
  ) => Promise<string | CheckpointDecision>
  /** 同层 / parallel 节点的最大并发数（默认 os.availableParallelism()，与 DSH 对齐）。 */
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
  /** B-2：runId -> 未经人工确认就放行的闸门记录。 */
  private readonly autoDecisions = new Map<
    string,
    Array<{ nodeId: string; decision: string; outcome: CheckpointOutcome; reason: string }>
  >()

  constructor(private readonly options: EngineOptions) {}

  private recordAutoDecision(
    runId: string,
    entry: { nodeId: string; decision: string; outcome: CheckpointOutcome; reason: string },
  ): void {
    this.autoDecisions.set(runId, [...(this.autoDecisions.get(runId) ?? []), entry])
  }

  private defaultMaxParallel(): number {
    try {
      return Math.max(1, os.availableParallelism())
    } catch {
      return Math.max(1, os.cpus().length || 4)
    }
  }

  private nodeTimeoutMsFor(node: WorkflowNode): number | undefined {
    return node.timeout_secs > 0 ? node.timeout_secs * 1_000 : this.options.nodeTimeoutMs
  }

  /** 有界并发 map：worker 在取下一个 index 前先检查取消信号。 */
  private async mapLimited<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
    signal?: AbortSignal,
    limitOverride?: number,
  ): Promise<Array<R | undefined>> {
    const limit = Math.max(1, limitOverride ?? this.options.maxParallel ?? this.defaultMaxParallel())
    const results = new Array<R | undefined>(items.length)
    let cursor = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        if (isSignalAborted(signal)) return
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
    // B-2：checkpoint 人工闸门挂起（定时/自动触发、无人工通道）。
    let waiting: { nodeId: string; reason: string; decision?: string } | undefined

    const layers = nodeLayers(spec.nodes)
    // 被分支跳过 / 因可选失败跳过的节点集合：后代必须一起跳过，
    // 否则 branch → A → C 里 A 跳过了 C 仍会执行（控制流错误）。
    const skippedNodes = new Set<string>()
    for (const layer of layers) {
      if (failed) break
      // 用户点「停止」：不再启动新的一层节点。已经在跑的节点由各自的
      // 超时 / 工具取消信号收束（引擎不强行杀进程，避免半截副作用）。
      if (isSignalAborted(signal)) {
        cancelled = true
        errorMessage = 'workflow cancelled by user'
        break
      }
      // 恢复运行：已 finished 的节点不再执行。
      const pending = layer.filter((id) => nodeState.get(id)?.status !== 'finished')
      if (pending.length === 0) continue
      let results: Array<{ error?: string; optional: boolean; skipped?: boolean } | undefined>
      try {
        results = await this.mapLimited(
          pending,
          (id) => this.runNode(findNode(spec.nodes, id), spec, scope, nodeState, runId, skippedNodes, signal),
          signal,
        )
      } catch (error) {
        // B-2：人工闸门挂起不是失败：整条运行停在 waiting-decision，
        // 等 resumeWithDecision(runId, decision) 再继续。
        if (!(error instanceof WorkflowSuspension)) throw error
        waiting = { nodeId: error.nodeId, reason: error.reason, ...(error.decision === undefined ? {} : { decision: error.decision }) }
        break
      }
      if (isSignalAborted(signal)) {
        cancelled = true
        errorMessage = 'workflow cancelled by user'
        break
      }
      for (const result of results) {
        if (result === undefined) continue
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
    const status = waiting !== undefined ? 'waiting-decision' : cancelled ? 'cancelled' : failed ? 'failed' : 'finished'
    const autoDecisions = this.autoDecisions.get(runId) ?? []
    this.autoDecisions.delete(runId)
    this.emit({ type: 'run/finish', data: { runId, status, ...(waiting ?? {}) } })
    return {
      runId,
      status,
      outputs,
      nodes: Object.fromEntries(nodeState.entries()),
      ...(waiting !== undefined ? { waiting } : {}),
      ...(autoDecisions.length > 0 ? { autoDecisions } : {}),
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
        const rawOutput = await this.executeNode(node, scope, runId, signal)
        const output = materializeNodeOutput(rawOutput, node.id)
        state.status = 'finished'
        state.output = output
        ;(scope.nodes as Record<string, unknown>)[node.id] = { output }
        this.emit({ type: 'node/finish', nodeId: node.id, data: { runId, output } })
        return { optional: node.optional }
      } catch (error) {
        // B-2：人工闸门挂起 → 节点保持 waiting，交上层把运行置为 waiting-decision。
        if (error instanceof WorkflowSuspension) {
          state.status = 'waiting'
          state.error = ''
          this.emit({
            type: 'node/waiting',
            nodeId: node.id,
            data: { runId, reason: error.reason, ...(error.decision === undefined ? {} : { decision: error.decision }) },
          })
          throw error
        }
        const message = error instanceof Error ? error.message : String(error)
        state.error = message
        if (isSignalAborted(signal)) {
          state.status = 'failed'
          this.emit({ type: 'node/error', nodeId: node.id, data: { runId, error: message } })
          return { error: message, optional: true }
        }
        if (attempts <= node.retry) {
          if (node.retry_delay_ms > 0) {
            await sleepAbortable(node.retry_delay_ms * attempts, signal)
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

  private async executeNode(node: WorkflowNode, scope: Scope, runId: string, signal?: AbortSignal): Promise<unknown> {
    if (isSignalAborted(signal)) throw new Error('workflow cancelled by user')
    const timeoutMs = this.nodeTimeoutMsFor(node)
    switch (node.type) {
      case 'tool': {
        const args = interpolateDeep(node.args, scope) as Record<string, unknown>
        const result = await runWithNodeTimeout(
          (sig) => this.options.tools.run(node.tool, args, { signal: sig }),
          timeoutMs,
          signal,
        )
        return result.output ?? result.content ?? null
      }
      case 'llm': {
        const prompt = interpolateDeep(node.prompt, scope)
        const system = node.system.length > 0 ? String(interpolateDeep(node.system, scope)) : undefined
        const text = await runWithNodeTimeout(
          (sig) => this.options.llm.chat([{ role: 'user', content: String(prompt) }], system, { signal: sig }),
          timeoutMs,
          signal,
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
        await sleepAbortable(seconds * 1000, signal)
        return { waitedSeconds: seconds }
      }
      case 'http': {
        return this.executeHttpNode(node, scope, timeoutMs, signal)
      }
      case 'foreach': {
        const items = interpolateDeep(node.config.items ?? [], scope) as unknown[]
        if (!Array.isArray(items)) throw new Error(`foreach 节点 ${node.id} 的 items 不是数组`)
        if (items.length > 1_000) throw new Error(`foreach/loop 迭代次数超过 1000 上限：${items.length}`)
        const asVar = String(node.config.as_var ?? 'item')
        const runOneItem = async (item: unknown): Promise<unknown[]> => {
          if (isSignalAborted(signal)) throw new Error('foreach cancelled')
          const localScope: Scope = {
            ...scope,
            nodes: { ...(scope.nodes as Record<string, unknown>) },
            [asVar]: item,
          }
          const outputs: unknown[] = []
          for (const child of node.body) {
            outputs.push(await this.executeNodeInScope(child, localScope, runId, signal))
          }
          return outputs
        }
        if (node.config.parallel === true) {
          const rawConcurrency = Number(node.config.concurrency)
          const concurrency =
            Number.isFinite(rawConcurrency) && rawConcurrency >= 1
              ? Math.min(100, Math.floor(rawConcurrency))
              : this.options.maxParallel ?? this.defaultMaxParallel()
          const groups = await this.mapLimited(items, runOneItem, signal, concurrency)
          return groups.flatMap((group) => group ?? [])
        }
        const collected: unknown[] = []
        for (const item of items) {
          const outputs = await runOneItem(item)
          collected.push(...outputs)
        }
        return collected
      }
      case 'loop': {
        const rawMax = Number(node.config.max_iterations ?? node.config.maxIterations ?? 10)
        const maxIterations = Math.max(1, Math.min(1_000, Number.isFinite(rawMax) ? Math.floor(rawMax) : 10))
        const until = typeof node.config.until === 'string' ? String(interpolateDeep(node.config.until, scope)).trim() : ''
        const asVar = String(node.config.as_var ?? 'item')
        const collected: unknown[] = []
        const loopCtx: { iteration: number; index: number; last: unknown } = { iteration: 0, index: 0, last: undefined }
        for (let index = 0; index < maxIterations; index += 1) {
          if (isSignalAborted(signal)) throw new Error('loop cancelled')
          loopCtx.iteration = index + 1
          loopCtx.index = index
          const localScope: Scope = {
            ...scope,
            nodes: { ...(scope.nodes as Record<string, unknown>) },
            [asVar]: index,
            loop: loopCtx,
          }
          for (const child of node.body) {
            const output = await this.executeNodeInScope(child, localScope, runId, signal)
            collected.push(output)
            loopCtx.last = output
          }
          // do-until：跑完一轮 body 后检查 until，条件满足即停。
          if (until.length > 0 && Boolean(evaluateCondition(until, localScope))) break
        }
        return collected
      }
      case 'parallel': {
        const results = await this.mapLimited(
          node.body,
          (child) => this.executeNodeInScope(child, { ...scope, nodes: { ...(scope.nodes as Record<string, unknown>) } }, runId, signal),
          signal,
        )
        return results
      }
      case 'checkpoint': {
        const resolved = await this.resolveCheckpoint(runId, node)
        let decision = resolved.decision
        let approved = this.isApproved(node, decision)
        if (resolved.outcome === 'rejected') {
          approved = false
        } else if (resolved.outcome === 'timeout') {
          // B-2：超时默认 fail-closed。只有显式 on_timeout 才改变行为。
          if (node.on_timeout === 'reject') {
            approved = false
          } else if (node.on_timeout === 'default' && node.allow_default) {
            decision = node.default_decision
            approved = this.isApproved(node, decision)
            // B-2：显式声明才允许回落默认值——必须留痕，不能和人工批准混为一谈。
            this.recordAutoDecision(runId, {
              nodeId: node.id,
              decision,
              outcome: 'timeout',
              reason: resolved.reason ?? 'timeout',
            })
          } else {
            throw new Error(
              `checkpoint ${node.id} 决策超时（${resolved.reason ?? 'timeout'}），按 on_timeout=fail 拒绝执行`,
            )
          }
        } else if (resolved.outcome !== 'approved') {
          // 没有人工通道（定时 / 自动触发）：挂起整条运行，绝不取默认值放行。
          throw new WorkflowSuspension(node.id, resolved.reason ?? 'no-human-channel', decision)
        }
        if (!approved && node.on_reject === 'fail') {
          throw new Error(`checkpoint ${node.id} 被驳回：${decision}`)
        }
        return { decision, approved, outcome: resolved.outcome }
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
        return runWithNodeTimeout(
          (sig) =>
            this.options.runSubagent?.({
              runId,
              nodeId: node.id,
              prompt,
              ...(role === undefined ? {} : { role }),
              ...(tools === undefined ? {} : { tools }),
              signal: sig,
            }) as Promise<unknown>,
          timeoutMs,
          signal,
        )
      }
      case 'subworkflow': {
        if (this.options.runSubworkflow === undefined) {
          return { skipped: true, reason: 'subworkflow 节点未接线' }
        }
        return runWithNodeTimeout(
          (sig) =>
            this.options.runSubworkflow?.({
              runId,
              nodeId: node.id,
              id: String(interpolateDeep(node.config.id ?? '', scope)),
              inputs: interpolateDeep(node.config.inputs ?? {}, scope) as Record<string, unknown>,
              signal: sig,
            }) as Promise<unknown>,
          timeoutMs,
          signal,
        )
      }
      default:
        throw new Error(`未知节点类型：${node.type}`)
    }
  }

  /** A-5：http 节点 SSRF 防护 + 节点级 allowHosts + secrets 仅注入白名单 host。 */
  private async executeHttpNode(
    node: WorkflowNode,
    scope: Scope,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const rawUrl = String(node.config.url ?? '')
    const url = String(interpolateDeep(node.config.url ?? '', scope))
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new WorkflowError(`http 节点 url 非法（host not allowed）：${url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new WorkflowError(`http 节点协议不允许（host not allowed）：${parsed.protocol}`)
    }
    const hostname = parsed.hostname.toLowerCase()
    const allowHosts = Array.isArray(node.config.allowHosts)
      ? node.config.allowHosts.map((item) => String(item).trim().toLowerCase()).filter((item) => item.length > 0)
      : []
    const inWhitelist = hostMatchesAllowList(hostname, allowHosts)
    if (!isHostAllowed(hostname)) {
      throw new WorkflowError(`http node host not allowed by network policy: ${hostname}`)
    }
    // secrets 只允许注入白名单 host 的请求头 / URL；非白名单带 secret 插值直接拒绝。
    const rawHeaders = JSON.stringify(node.config.headers ?? {})
    if ((templateUsesSecrets(rawUrl) || templateUsesSecrets(rawHeaders)) && !inWhitelist) {
      throw new WorkflowError(`http node secrets 仅允许注入白名单 host 的请求头（host not allowed for secrets）: ${hostname}`)
    }
    if (allowHosts.length > 0 && !inWhitelist) {
      throw new WorkflowError(`http node host not allowed by allowHosts: ${hostname}`)
    }
    if (allowHosts.length === 0 && isPrivateOrLoopbackHost(hostname)) {
      throw new WorkflowError(`http node host not allowed (SSRF private/loopback blocked): ${hostname}`)
    }
    const method = String(interpolateDeep(node.config.method ?? 'GET', scope)).toUpperCase()
    const body = node.config.body === undefined ? undefined : String(interpolateDeep(node.config.body, scope))
    const headers = interpolateDeep(node.config.headers ?? {}, scope) as Record<string, string>
    return runWithNodeTimeout(
      async (sig) => {
        const response = await fetch(url, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
          signal: sig,
        })
        const text = await response.text()
        let parsedBody: unknown = text
        try {
          parsedBody = JSON.parse(text)
        } catch {
          /* 非 JSON 用文本 */
        }
        return { status: response.status, ok: response.ok, body: parsedBody }
      },
      timeoutMs ?? 60_000,
      signal,
    )
  }

  /** 在给定作用域里跑内联子节点（foreach/parallel/loop 用）：复用 retry / timeout / optional 语义。 */
  private async executeNodeInScope(node: WorkflowNode, scope: Scope, runId: string, signal?: AbortSignal): Promise<unknown> {
    let attempts = 0
    for (;;) {
      attempts += 1
      try {
        const output = await this.executeNode(node, scope, runId, signal)
        ;(scope.nodes as Record<string, unknown>)[node.id] = { output }
        return output
      } catch (error) {
        if (error instanceof WorkflowSuspension) throw error
        if (isSignalAborted(signal)) throw error
        if (attempts <= node.retry) {
          if (node.retry_delay_ms > 0) await sleepAbortable(node.retry_delay_ms * attempts, signal)
          continue
        }
        if (node.optional) return null
        throw error
      }
    }
  }

  private emit(event: RunEvent): void {
    this.options.onEvent?.(event)
  }

  /** 选项 id 是否代表「通过」（无 approve 选项时以第一个选项为准）。 */
  private isApproved(node: WorkflowNode, decision: string): boolean {
    const approveIds = node.options.filter((option) => option.kind === 'approve').map((option) => option.id)
    return approveIds.length > 0 ? approveIds.includes(decision) : node.options[0]?.id === decision
  }

  /**
   * B-2：解析一次 checkpoint 决策。
   *
   * 没有接线等待实现 → `unavailable`（fail-closed，由上层挂起运行）。
   * 旧契约的裸字符串要过一遍歧义检查：当节点有多个选项、且返回值恰好等于
   * `default_decision`、又没有显式 `allow_default` 时，无法区分「人工点了通过」
   * 与「实现回落到默认值」，一律按 `unavailable` 处理，不放行。
   */
  private async resolveCheckpoint(runId: string, node: WorkflowNode): Promise<CheckpointDecision> {
    if (this.options.waitForDecision === undefined) {
      return { decision: node.default_decision, outcome: 'unavailable', reason: 'no-gate-wired' }
    }
    const controller = new AbortController()
    const timeoutMs = node.timeout_secs > 0 ? node.timeout_secs * 1_000 : this.options.nodeTimeoutMs
    try {
      const raw = await this.options.waitForDecision(runId, node, {
        signal: controller.signal,
        ...(timeoutMs !== undefined && timeoutMs > 0 ? { timeoutMs } : {}),
      })
      if (typeof raw !== 'string') return raw
      return { decision: raw, outcome: this.classifyBareDecision(node, raw) }
    } finally {
      controller.abort()
    }
  }

  private classifyBareDecision(node: WorkflowNode, decision: string): CheckpointOutcome {
    const approveIds = node.options.filter((option) => option.kind === 'approve').map((option) => option.id)
    if (approveIds.length > 0) {
      if (!approveIds.includes(decision)) {
        return node.options.some((option) => option.id === decision) ? 'rejected' : 'unavailable'
      }
      const ambiguous = node.options.length > 1 && decision === node.default_decision && !node.allow_default
      return ambiguous ? 'unavailable' : 'approved'
    }
    if (node.options.length === 0) return decision.length > 0 ? 'approved' : 'unavailable'
    return node.options[0]?.id === decision ? 'approved' : 'unavailable'
  }
}

function findNode(nodes: WorkflowNode[], id: string): WorkflowNode {
  const found = nodes.find((node) => node.id === id)
  if (found === undefined) throw new Error(`节点不存在：${id}`)
  return found
}

/**
 * A-6：节点输出值边界（对齐 DSH materializeFromRealm 精神）。
 * 拒绝循环引用、函数、Symbol、BigInt、非有限数、稀疏数组与 exotic prototype 对象，
 * 抛可读 WorkflowError，并返回 structuredClone 后的纯数据拷贝（不共享可变引用）。
 */
export function materializeNodeOutput(value: unknown, nodeId: string): unknown {
  const ancestors = new WeakSet<object>()
  const visit = (input: unknown, path: string): unknown => {
    if (input === null || input === undefined) return input
    const kind = typeof input
    if (kind === 'string' || kind === 'boolean') return input
    if (kind === 'number') {
      if (!Number.isFinite(input)) throw new WorkflowError('节点 ' + nodeId + ' 输出不满足纯数据边界：' + path + ' 是非有限数字（NaN / Infinity）')
      return input
    }
    if (kind === 'function' || kind === 'symbol' || kind === 'bigint') {
      throw new WorkflowError('节点 ' + nodeId + ' 输出不满足纯数据边界：' + path + ' 包含不可序列化的 ' + kind)
    }
    if (kind !== 'object') return undefined
    const obj = input as object
    if (ancestors.has(obj)) {
      throw new WorkflowError('节点 ' + nodeId + ' 输出不满足纯数据边界：' + path + ' 存在循环引用')
    }
    if (Array.isArray(obj)) {
      ancestors.add(obj)
      const out: unknown[] = []
      for (let i = 0; i < obj.length; i += 1) {
        if (!(i in obj)) throw new WorkflowError('节点 ' + nodeId + ' 输出不满足纯数据边界：' + path + ' 含稀疏数组空位')
        out.push(visit((obj as unknown[])[i], path + '[' + i + ']'))
      }
      ancestors.delete(obj)
      return out
    }
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      throw new WorkflowError('节点 ' + nodeId + ' 输出不满足纯数据边界：' + path + ' 含非普通对象原型（Map / Set / 类实例等）')
    }
    ancestors.add(obj)
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(obj)) {
      out[key] = visit(val, path + '.' + key)
    }
    ancestors.delete(obj)
    return out
  }
  const normalized = visit(value, 'output')
  return normalized === undefined ? undefined : structuredClone(normalized)
}


function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/** A-5：可中止的 sleep——signal abort 时立即 reject，绝不睡满整个时长。 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (isSignalAborted(signal)) {
      reject(new Error('sleep aborted by workflow cancel'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error('sleep aborted by workflow cancel'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 节点级超时 / 取消包装：给 fn 一个组合后的 AbortSignal。
 * 外层 signal 中止或超时到点时都会 abort 该 signal（透传给 tools.run / llm.chat / fetch），
 * 并立即 reject，避免底层 Promise 忽略 signal 时工作流被无限挂住。
 */
function runWithNodeTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number | undefined,
  outerSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const hasTimeout = timeoutMs !== undefined && timeoutMs > 0
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fnDone: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onOuterAbort)
      fnDone()
    }
    const onOuterAbort = (): void => {
      controller.abort()
      finish(() => reject(new Error('workflow cancelled by user')))
    }
    const timer = hasTimeout
      ? setTimeout(() => {
          controller.abort()
          finish(() => reject(new Error(`节点执行超时（${timeoutMs}ms）`)))
        }, timeoutMs)
      : undefined
    if (outerSignal?.aborted === true) {
      onOuterAbort()
      return
    }
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true })
    let running: Promise<T>
    try {
      running = fn(controller.signal)
    } catch (error) {
      finish(() => reject(error))
      return
    }
    running.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    )
  })
}

function templateUsesSecrets(source: string): boolean {
  return /\{\{\s*secrets(?:\.|\[)/i.test(source)
}

function hostMatchesAllowList(hostname: string, allowHosts: readonly string[]): boolean {
  if (allowHosts.length === 0) return false
  const host = hostname.toLowerCase()
  return allowHosts.some((entry) => {
    const clean = entry.replace(/^\*?\./, '').replace(/^\./, '')
    return host === clean || host.endsWith(`.${clean}`)
  })
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) return true
  if (host === '::1' || host === '0.0.0.0' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
  if (host.startsWith('127.') || host.startsWith('10.') || host.startsWith('192.168.') || host.startsWith('169.254.') || host.startsWith('0.')) return true
  const m172 = /^172\.(\d+)\./.exec(host)
  if (m172 !== null) {
    const second = Number(m172[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}
