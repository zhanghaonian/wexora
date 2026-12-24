/**
 * Wexora「过程组」（reasoning + 工具调用）的 cordis 客户端插件。
 *
 * 背景：Wexora 装配的客户端是 0.1.1-rc.2，它的 chat 视图只有扁平的
 * `conversation.chat.node` keyed 座位（无 0.2.3 的 Group Definition 引擎）。
 * 0.2.3 会把**同一轮（turn）**的推理 + 工具调用收进一个可展开/折叠的过程组，
 * 组标题带 shimmer，位于该轮回复上方。
 *
 * 分组键为什么是 turn 而不是 step：
 *   node seat 的 key 里，`assistant-step` 的 id 是 `${turn}:${step}`，而
 *   `tool-call` 的 id 是 callId（见 runtime `conversationContextKey`）。两者
 *   唯一可靠的共同坐标是 `node.location` 的 turn/step（由事件 data.turn /
 *   data.step 经 LocationIndex 解析）。若按 step 分组，同一轮多步工具调用会
 *   拆成多个「已处理 N 项」组；且只有工具、没有可见 assistant-step 的步骤
 *   会漏配而把工具行留在组外。按 turn 分组后：
 *     - 一轮只有一个组（挂在该轮第一个可见 assistant-step 上）；
 *     - 该轮所有 tool-call 行（无论 step）都收进组内；
 *     - 没有可见 assistant-step 的轮次仍按原样渲染工具（兜底）。
 *
 * 实现路径（只用到框架自带的 slot 机制 + react）：
 *   1. 用 `priority: -1` 的 keyed 登记**遮蔽** `assistant-step` 与 `tool-call`
 *      两个 node 渲染器（slot 规则：同 cell 低 priority 先渲染，即胜出）。
 *   2. 遮蔽条目在 `register` 时声明空 `children: {}`，登记后把 `tool.call.toolview`
 *      补进条目的 `children`（运行期 `standardKit` 会据此给条目一个
 *      `renderSlot` 绑定，授权它渲染 toolview 子 slot）。这样自绘组内工具行时
 *      仍走官方 toolview keyed 分发，工具卡片 / 任务卡 / 问答卡全部保留。
 *   3. `assistant-step` 座位渲染：若本节点是该轮第一个可见 assistant-step，
 *      渲染组标题 + 该轮全部推理行 + 该轮全部工具行，下方仍是原始
 *      AssistantNodeView（把 reasoning 块过滤后传入，避免推理重复）；同一轮的
 *      其它 assistant-step 只渲染过滤后的回复。
 *   4. `tool-call` 座位在「同 turn 存在可见 assistant-step」时返回 null，
 *      否则回退渲染原始 ToolCallTree（例如只有工具、没有可见助手内容的轮次）。
 *
 * 折叠状态是模块级 mini store（按 session + turn），运行中默认展开，
 * 结束后默认折叠，用户点击可覆盖。
 */

import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'

/** cordis 服务依赖（服务名，不是包名）。 */
export const inject = ['slots', 'connection', 'locale', 'sessions'] as const

/* ------------------------------------------------------------------ *
 * 局部类型（框架内部 node / slot entry 的最小面）
 * ------------------------------------------------------------------ */

interface ChatNode {
  key: string
  kind: string
  anchorSeq: number
  location?: {
    kind: string
    turn?: { turn: number; status?: string }
    step?: { step: number }
  }
  visibility?: string
  data: any
}

type SlotEntry = {
  component: React.ComponentType<any>
  options: { key?: string; priority?: number; [key: string]: unknown }
  children?: Record<string, unknown>
  [key: string]: unknown
}

type SlotsService = {
  entries(key: string): SlotEntry[]
  register(options: Record<string, unknown>, component: React.ComponentType<any>): () => void
  inject(key: string, callback: () => (() => void) | undefined): () => void
  subscribe(key: string, listener: () => void): () => void
}

/**
 * 遮蔽渲染器的「空输出」：必须返回一个真实元素，不能返回 null ——
 * 框架的 `renderSlot` 在条目返回 null 时会回退到 fallback（JsonBox），
 * 于是空座位仍渲染出占位块（表现为组与正文之间的空白行）。
 */
const HIDDEN: React.JSX.Element = <span aria-hidden="true" className="wx-hidden-seat" />

/** node 渲染器的公共 owner + kit props（0.1.1 ChatNodeSeat 实际下发的子集）。 */
interface NodeRendererProps {  node: ChatNode
  sessionId?: string
  useSession: (selector: (snapshot: any) => any, eq?: (a: any, b: any) => boolean) => any
  useTurnData: (key: string) => any
  t: (key: string, params?: Record<string, unknown>) => string
  selectedCallId?: string
  cwd?: string
  openFile: (path: string) => Promise<unknown>
  inspectCall: (callId: string) => void
  renderMessageImages: (owner: any) => React.ReactNode
  fileMentions: (owner: any) => any
  renderSlot: (key: string, owner?: any, opts?: any) => React.ReactNode
  /** 本插件注入的原始渲染器与 hook。 */
  AssistantView?: React.ComponentType<any>
  ToolCallTree?: React.ComponentType<any>
  useHostDescription: (selector: (description: any) => any) => any
}

/* ------------------------------------------------------------------ *
 * 折叠状态 store
 * ------------------------------------------------------------------ */

type Listener = () => void
const collapseState = new Map<string, boolean>()
const collapseListeners = new Set<Listener>()
let collapseVersion = 0

/**
 * tool-call 座位自己的 `renderSlot`（按 callId 索引）。
 *
 * 过程组把工具行搬进 assistant-step 的渲染树，但 assistant-step 的
 * `renderSlot` 绑定的是 assistant-step 的 owner，不是 tool-call 的 owner；
 * 直接拿它去 `renderSlot('tool.call.toolview', …)` 会解析不到 keyed
 * toolview，回退成 GenericToolCard（原始输出 / 整段 diff），这正是
 * 「工具调用渲染很混乱」的根因。ToolCallProxy 是 tool-call 座位的遮蔽
 * 渲染器，它的 props.renderSlot 才是正确绑定的那一个，这里按 callId 存下来
 * 供过程组复用。
 */
const toolRenderSlots = new Map<string, NodeRendererProps['renderSlot']>()
let toolSlotVersion = 0
let toolSlotScheduled = false
const toolSlotListeners = new Set<Listener>()

function subscribeToolSlots(listener: Listener): () => void {
  toolSlotListeners.add(listener)
  return () => {
    toolSlotListeners.delete(listener)
  }
}

function toolSlotsVersion(): number {
  return toolSlotVersion
}

function rememberToolRenderSlot(callId: string, renderSlot: NodeRendererProps['renderSlot']): void {
  if (callId.length === 0) return
  if (toolRenderSlots.get(callId) === renderSlot) return
  toolRenderSlots.set(callId, renderSlot)
  // 在 render 期间同步通知 useSyncExternalStore 会触发「渲染中更新」告警；
  // 合并到微任务，等这一轮 render 提交后再让过程组重渲染。
  if (toolSlotScheduled) return
  toolSlotScheduled = true
  queueMicrotask(() => {
    toolSlotScheduled = false
    toolSlotVersion += 1
    for (const listener of [...toolSlotListeners]) listener()
  })
}

function subscribeCollapse(listener: Listener): () => void {
  collapseListeners.add(listener)
  return () => {
    collapseListeners.delete(listener)
  }
}

function collapseVersionSnapshot(): number {
  return collapseVersion
}

function setCollapse(key: string, value: boolean): void {
  if (collapseState.get(key) === value) return
  collapseState.set(key, value)
  collapseVersion += 1
  for (const listener of [...collapseListeners]) listener()
}

function readCollapse(key: string): boolean | undefined {
  return collapseState.get(key)
}

function useCollapse(key: string | null): boolean | undefined {
  React.useSyncExternalStore(subscribeCollapse, collapseVersionSnapshot)
  return key === null ? undefined : readCollapse(key)
}

/* ------------------------------------------------------------------ *
 * hostDescription hook（ToolCallTree 需要；源来自 connection 服务）
 * ------------------------------------------------------------------ */

interface HostDescriptionSource {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => any
}

function makeHostDescriptionHook(
  source: HostDescriptionSource | undefined,
): (selector: (description: any) => any) => any {
  return (selector: (description: any) => any): any => {
    if (source === undefined) return undefined
    return React.useSyncExternalStore(source.subscribe, () => selector(source.getSnapshot()))
  }
}

/* ------------------------------------------------------------------ *
 * 工具函数
 * ------------------------------------------------------------------ */

const EMPTY_ORDER: readonly string[] = []

function readCoordinates(node: ChatNode): { turn?: number; step?: number } {
  const location = node.location
  if (location === undefined) return {}
  if (location.kind === 'step') {
    return { turn: location.turn?.turn, step: location.step?.step }
  }
  if (location.kind === 'turn') return { turn: location.turn?.turn }
  return {}
}

function turnStatusOf(node: ChatNode): string | undefined {
  const location = node.location
  if (location === undefined) return undefined
  if (location.kind === 'step' || location.kind === 'turn') return location.turn?.status
  return undefined
}

function firstLine(text: string): string {
  // 模型输出的 reasoning 常以 "\n\n" 开头；直接取第一行会得到空摘要
  // （截图里一排没有内容的「思考」行）。这里取第一个非空行。
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

/**
 * 流式推理的「最新一行」。
 *
 * 0.2.3 的 ReasoningRow 在 `running` 时用 latestLine（摘要跟随文本末尾），
 * 结束后才回到 firstLine。旧实现无条件用 firstLine，于是整段思考期间摘要
 * 冻结在第一行 —— 看起来就像「思考内容没有渲染」。
 */
function latestLine(text: string): string {
  // 末尾的换行 / 空白不算内容，否则摘要会停在空行上。
  const visible = text.trimEnd()
  const newline = visible.lastIndexOf('\n')
  return newline === -1 ? visible : visible.slice(newline + 1)
}

function toolNameOf(node: ChatNode): string {
  const root = node.data?.root
  // 运行中的工具块把名字放在 root.name；已结束的工具结果节点（kind: "tool-result"）
  // 把名字放在 root.call.name（见框架的 rootResult）。两者都要认，否则已结束会话
  // 里的工具行永远匹配不到展示名映射。
  return String(root?.name ?? root?.call?.name ?? '')
}

/**
 * Wexora 内置工具名 → 0.2.3 的展示名。
 *
 * 框架的 TOOL_VARIANTS 只认识 bash / read / write / edit 等名字；Wexora 的
 * run_command / read_file 会落到 others 变体，标题显示成「Tool call」，
 * 与框架原生输出不一致。这里只改渲染用的 node 副本，不动会话数据。
 */
const DISPLAY_TOOL_NAMES: Record<string, string> = {
  run_command: 'bash',
  read_file: 'read',
  write_file: 'write',
  edit_file: 'edit',
  // Wexora 的补丁 / 目录 / 搜索 / 联网工具也归到框架已有的 toolview，
  // 否则会回退成 GenericToolCard（整段 diff / 原始输出），过程组又很乱。
  apply_patch: 'edit',
  list_dir: 'read',
  glob: 'search',
  search_text: 'search',
  web_fetch: 'web',
  web_search: 'search',
  view_image: 'read',
}

function withDisplayToolName(node: ChatNode): ChatNode {
  const root = node.data?.root
  if (root === undefined) return node
  const current = toolNameOf(node)
  const display = DISPLAY_TOOL_NAMES[current]
  if (display === undefined || current === display) return node
  // 同时改写 root.name 与 root.call.name：运行中块读前者，已结束结果节点读后者。
  const nextRoot =
    root.call !== undefined && root.call !== null && typeof root.call === 'object'
      ? { ...root, name: display, call: { ...root.call, name: display } }
      : { ...root, name: display }
  // apply_patch 的参数是 { edits: [{ path, old_string, new_string }] }，
  // 框架的 write/edit toolview 只认顶层 path；不改写的话摘要会退化成
  // 整段 JSON（截图里那坨 diff 就是它）。这里只改渲染副本，不动会话数据。
  if (current === 'apply_patch') {
    const argsRaw = nextRoot.call?.argsRaw ?? nextRoot.argsRaw
    if (typeof argsRaw === 'string' && argsRaw.length > 0) {
      try {
        const args = JSON.parse(argsRaw) as { edits?: Array<{ path?: unknown }> }
        const firstPath = args.edits?.[0]?.path
        if (typeof firstPath === 'string' && firstPath.length > 0) {
          const rewritten = JSON.stringify({
            path: firstPath,
            ...(Array.isArray(args.edits) ? { edits: args.edits.length } : {}),
          })
          if (nextRoot.call !== undefined) nextRoot.call = { ...nextRoot.call, argsRaw: rewritten }
          else nextRoot.argsRaw = rewritten
        }
      } catch {
        /* 参数不是 JSON 时保持原样 */
      }
    }
  }
  return { ...node, data: { ...node.data, root: nextRoot } }
}

/** 组标题图标：按工具名做最小映射，未知回退到思考图标。 */
function GroupIcon({ name, running }: { name: string; running: boolean }): React.JSX.Element {
  const lower = name.toLowerCase()
  if (running && lower === '') return <P.IconThinkOutline14 size={14} />
  if (lower.includes('read') || lower.includes('fetch') || lower.includes('browse')) {
    return <P.IconBrowseOutline16 size={16} />
  }
  if (lower.includes('search') || lower.includes('grep')) return <P.IconSearchOutline16 size={16} />
  if (lower.includes('edit') || lower.includes('write') || lower.includes('str')) {
    return <P.IconEditOutline16 size={16} />
  }
  if (lower.includes('bash') || lower.includes('shell') || lower.includes('pwsh')) {
    return <P.IconApiOutline14 size={14} />
  }
  if (lower.includes('web')) return <P.IconGlobeOutline14 size={14} />
  if (lower.includes('agent') || lower.includes('subagent')) return <P.IconAgentPresetOutline16 size={16} />
  if (lower.includes('question') || lower.includes('ask')) return <P.IconQuestionOutline14 size={14} />
  if (lower.includes('todo') || lower.includes('task')) return <P.IconChecklistOutline14 size={14} />
  return <P.IconThinkOutline14 size={14} />
}

/* ------------------------------------------------------------------ *
 * 推理行（复刻 0.2.3 ReasoningRow 的极简形态）
 * ------------------------------------------------------------------ */

function GroupReasoning({ text, running }: { text: string; running: boolean }): React.JSX.Element {
  const [expanded, setExpanded] = React.useState(false)
  const summaryRef = React.useRef<HTMLSpanElement | null>(null)
  // 运行中跟随最新一行，结束后回到首行（对齐 0.2.3 ReasoningRow）。
  const summary = running ? latestLine(text) : firstLine(text)
  // 摘要用 nowrap + ellipsis 截断；运行中把视口滚到行尾，让最新内容可见。
  // 用 rAF 合并一帧内的多次 chunk，避免每个 delta 都强制同步布局。
  React.useEffect(() => {
    if (typeof requestAnimationFrame !== 'function') return undefined
    const frame = requestAnimationFrame(() => {
      const element = summaryRef.current
      if (element === null) return
      element.scrollLeft = running ? Math.max(0, element.scrollWidth - element.clientWidth) : 0
    })
    return () => cancelAnimationFrame(frame)
  }, [running, summary])
  return (
    <div className="wx-group-reasoning" data-state={running ? 'running' : 'ok'}>
      <P.DisclosureRow
        icon={<P.IconThinkOutline14 size={14} />}
        title="思考"
        open={expanded}
        expandable
        expandOnRowClick
        onToggle={() => setExpanded((value) => !value)}
        collapsedContent={
          summary === '' ? undefined : (
            <span
              ref={summaryRef}
              className="wx-group-reasoning__summary"
              data-follow-end={running || undefined}
            >
              {summary}
            </span>
          )
        }
      >
        <div className="wx-group-reasoning__body">{text.trim()}</div>
      </P.DisclosureRow>
    </div>
  )
}

function GroupToolRow(props: {
  nodeKey: string
  useSession: NodeRendererProps['useSession']
  renderSlot: NodeRendererProps['renderSlot']
  t: NodeRendererProps['t']
  selectedCallId?: string
  cwd?: string
  openFile: NodeRendererProps['openFile']
  inspectCall: NodeRendererProps['inspectCall']
  ToolCallTree?: React.ComponentType<any>
  useHostDescription: NodeRendererProps['useHostDescription']
}): React.JSX.Element | null {
  const { nodeKey, useSession, ToolCallTree } = props
  // tool-call 座位的 renderSlot 可能在本行之后才渲染出来；订阅版本号，
  // 一旦捕获到就重渲染，避免首帧回退成 GenericToolCard 后一直不更新。
  React.useSyncExternalStore(subscribeToolSlots, toolSlotsVersion)
  // 与 ChatNodeSeat 一样按 key 订阅单个 node：工具结果流式更新时本行自行重渲染。
  const node = useSession((snapshot: any): ChatNode | undefined => snapshot.chat.nodes?.get(nodeKey))
  const displayNode = React.useMemo(
    () => (node === undefined ? undefined : withDisplayToolName(node)),
    [node],
  )
  // 优先用 tool-call 座位自己的 renderSlot（见 rememberToolRenderSlot）；
  // 拿不到时退回 assistant-step 的，至少不会整行消失。
  const callId = node?.data?.root?.callId ?? nodeKey.replace(/^\d+:tool-call/, '')
  const renderSlot = toolRenderSlots.get(callId) ?? props.renderSlot
  const Tree = ToolCallTree
  if (displayNode === undefined || Tree === undefined) return HIDDEN
  return (
    <Tree
      node={displayNode}
      renderSlot={renderSlot}
      t={props.t}
      selectedCallId={props.selectedCallId}
      cwd={props.cwd}
      openFile={props.openFile}
      inspectCall={props.inspectCall}
      useHostDescription={props.useHostDescription}
    />
  )
}

/* ------------------------------------------------------------------ *
 * 组条目：按事件时序（step → block）收集同一轮的推理 / 工具
 * ------------------------------------------------------------------ */

type TurnItem =
  | { kind: 'reasoning'; text: string; anchorSeq: number; nodeKey: string; blockIndex: number }
  | { kind: 'text'; text: string; anchorSeq: number; nodeKey: string; blockIndex: number }
  | { kind: 'tool'; key: string; callId: string; name: string; anchorSeq: number }

/**
 * tool-call 座位的 key（runtime 的 `conversationContextKey`：
 * `${kind.length}:${kind}${id}`）。
 */
function toolNodeKey(callId: string): string {
  return `${'tool-call'.length}:tool-call${callId}`
}

/**
 * 收集同一轮的组内条目，**按事件发生的先后**排序。
 *
 * 不能直接按 `chat.order`（anchorSeq 升序）遍历：assistant-step 的 anchorSeq
 * 在流式期间是 `firstVisibleSeq`，一旦该步收到 `assistant/message` 就跳成
 * `settled.seq`；而 tool-call 的 anchorSeq 是 `tool/call` 的 seq，服务端在
 * 工具块 block-end 时就发 `tool/call`，早于 `assistant/message`。于是这一步
 * 一结束，anchorSeq 就反超所有工具行，`order` 翻转成 [tool-call, step] ——
 * 组内工具行被排到推理行**上面**，组本身也跳到工具座位之后（表现为「工具
 * 调用 / 思考没有出现在它该出现的位置」）。
 *
 * 这里改为以 assistant-step 的 `data.blocks` 为准：blocks 本身就是模型输出
 * 的时序（reasoning / text / tool-call 交替），tool-call 块按 callId 映射回
 * 对应的 tool-call 座位。没有被任何块覆盖的工具行（例如该步没有可见助手
 * 内容，座位因此不在 `order` 里）按它们自己的 step 归位，保证既不丢行、
 * 也不会跑到后面步骤的条目之后。
 */
function collectTurnItems(
  order: readonly string[],
  nodeStore: any,
  turn: number,
  keepLastText = false,
): TurnItem[] {
  if (typeof nodeStore?.get !== 'function') return []
  const stepOf = (node: ChatNode): number => readCoordinates(node).step ?? 0

  const steps: ChatNode[] = []
  const tools: ChatNode[] = []
  for (const key of order) {
    const candidate = nodeStore.get(key) as ChatNode | undefined
    if (candidate === undefined) continue
    if (readCoordinates(candidate).turn !== turn) continue
    if (candidate.kind === 'assistant-step') steps.push(candidate)
    else if (candidate.kind === 'tool-call') tools.push(candidate)
  }
  // 同一轮的多步按 step 升序；step 缺失时退回 anchorSeq，保持稳定。
  steps.sort((left, right) => stepOf(left) - stepOf(right) || left.anchorSeq - right.anchorSeq)

  const seenTools = new Set<string>()
  const byStep = new Map<number, TurnItem[]>()

  for (const step of steps) {
    const items: TurnItem[] = []
    const blocks = Array.isArray(step.data?.blocks) ? step.data.blocks : []
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index] as { kind?: string; text?: unknown; callId?: unknown } | undefined
      if (block === undefined) continue
      if (block.kind === 'reasoning') {
        if (typeof block.text !== 'string' || block.text.trim() === '') continue
        items.push({
          kind: 'reasoning',
          text: block.text,
          anchorSeq: step.anchorSeq,
          nodeKey: step.key,
          blockIndex: index,
        })
        continue
      }
      if (block.kind === 'text') {
        if (typeof block.text !== 'string' || block.text.trim() === '') continue
        items.push({
          kind: 'text',
          text: block.text,
          anchorSeq: step.anchorSeq,
          nodeKey: step.key,
          blockIndex: index,
        })
        continue
      }
      if (block.kind !== 'tool-call') continue
      const callId = typeof block.callId === 'string' ? block.callId : ''
      if (callId === '') continue
      const key = toolNodeKey(callId)
      // tool/call 事件到达前座位还不存在：跳过，等它出现后本函数会重算。
      const node = nodeStore.get(key) as ChatNode | undefined
      if (node === undefined || seenTools.has(key)) continue
      seenTools.add(key)
      items.push({ kind: 'tool', key, callId, name: toolNameOf(node), anchorSeq: node.anchorSeq })
    }
    byStep.set(stepOf(step), items)
  }

  // 未被任何 assistant-step 块覆盖的工具行：按自己的 step 归位（该步没有
  // 可见助手内容时，这一步在 byStep 里还没有条目）。
  const tail: TurnItem[] = []
  for (const tool of tools) {
    if (seenTools.has(tool.key)) continue
    seenTools.add(tool.key)
    const item: TurnItem = { kind: 'tool', key: tool.key, callId: tool.data?.root?.callId ?? '', name: toolNameOf(tool), anchorSeq: tool.anchorSeq }
    const step = readCoordinates(tool).step
    if (step === undefined) {
      tail.push(item)
      continue
    }
    const list = byStep.get(step)
    if (list === undefined) byStep.set(step, [item])
    else list.push(item)
  }
  tail.sort((left, right) => left.anchorSeq - right.anchorSeq)

  const result: TurnItem[] = []
  for (const step of [...byStep.keys()].sort((left, right) => left - right)) {
    result.push(...(byStep.get(step) ?? []))
  }
  const all = result.concat(tail)
  // 最后一段正文是「结论」，留给 AssistantGroupView 单独渲染；
  // 其余正文（进度说明）收进折叠的过程组。
  // 回合运行中不摘：此时最后一段正文只是「进度说明」，还不是结论，
  // 摘出来会把它顶到结论位置（截图里正文偏离到结论区的问题）。
  let lastTextIndex = -1
  if (!keepLastText) {
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index]?.kind === 'text') {
        lastTextIndex = index
        break
      }
    }
  }
  if (lastTextIndex >= 0) all.splice(lastTextIndex, 1)
  return all
}

/** 该轮是否存在可见的 assistant-step（即过程组的挂载点）。 */
function turnHasAssistant(order: readonly string[], nodeStore: any, turn: number | undefined): boolean {
  if (turn === undefined || typeof nodeStore?.get !== 'function') return false
  for (const key of order) {
    const candidate = nodeStore.get(key) as ChatNode | undefined
    if (candidate === undefined || candidate.kind !== 'assistant-step') continue
    if (readCoordinates(candidate).turn === turn) return true
  }
  return false
}

/** 本节点是否是该轮第一个可见 assistant-step（过程组挂载点）。 */
function isTurnAnchor(order: readonly string[], nodeStore: any, node: ChatNode): boolean {
  const turn = readCoordinates(node).turn
  if (turn === undefined || typeof nodeStore?.get !== 'function') return false
  for (const key of order) {
    const candidate = nodeStore.get(key) as ChatNode | undefined
    if (candidate === undefined) continue
    if (readCoordinates(candidate).turn !== turn) continue
    if (candidate.kind !== 'assistant-step') continue
    return candidate.key === node.key
  }
  return false
}

/* ------------------------------------------------------------------ *
 * assistant-step 遮蔽渲染器：过程组 + 原回复
 * ------------------------------------------------------------------ */

function AssistantGroupView(props: NodeRendererProps): React.JSX.Element | null {
  const {
    node,
    sessionId,
    useSession,
    useTurnData,
    t,
    openFile,
    renderMessageImages,
    fileMentions,
    renderSlot,
    AssistantView,
    ToolCallTree,
    useHostDescription,
  } = props
  const data = (node.data ?? {}) as any
  const coordinates = React.useMemo(() => readCoordinates(node), [node])
  // 订阅整个 chat 快照对象：`chat.nodes` 是稳定引用的可变 Map，只订阅它 /
  // `chat.order` 会在「仅内容更新」（推理文本流式增长）时漏掉重算。
  const chat = useSession((snapshot: any) => snapshot.chat) as
    | { order?: readonly string[]; nodes?: any }
    | undefined
  const order = chat?.order ?? EMPTY_ORDER
  const nodeStore = chat?.nodes

  const turn = coordinates.turn
  const anchor = React.useMemo(
    () => isTurnAnchor(order, nodeStore, node),
    [order, nodeStore, node],
  )
  // 只有最后一个 step 的回复是「结论」；前面的正文都是过程，收进折叠组。
  // 用 nodeStore 实时计算，避免 node.location 缓存导致中间步骤的回复不消失。
  const lastStepNumber = React.useMemo(() => {
    if (turn === undefined || typeof nodeStore?.values !== 'function') return undefined
    let max = 0
    for (const candidate of nodeStore.values() as Iterable<ChatNode>) {
      if (readCoordinates(candidate).turn !== turn) continue
      const step = readCoordinates(candidate).step
      if (step !== undefined && step > max) max = step
    }
    return max > 0 ? max : undefined
  }, [nodeStore, turn])
  const isLastStep = lastStepNumber === undefined || lastStepNumber === coordinates.step

  const running = turnStatusOf(node) === 'open' || data.status === 'running'
  const interrupted = data.status === 'interrupted'

  const items = React.useMemo(
    () => (turn === undefined || !anchor ? [] : collectTurnItems(order, nodeStore, turn, running)),
    [chat, order, nodeStore, turn, anchor, running],
  )

  // 只有能被官方 toolview 渲染的工具才算「组内工具」；否则工具行回退到原始渲染。
  const canRenderTools = ToolCallTree !== undefined && typeof renderSlot === 'function'
  const renderableTools = canRenderTools
    ? items.filter((item): item is Extract<TurnItem, { kind: 'tool' }> => item.kind === 'tool')
    : []
  const reasoning = items.filter((item): item is Extract<TurnItem, { kind: 'reasoning' }> => item.kind === 'reasoning')
  // 组内实际渲染的条目：工具不可渲染时不留给组（由 tool-call 座位兜底），
  // 但正文 / 推理仍要留在组里，否则运行中的进度说明会无处可去。
  const visibleItems: TurnItem[] = canRenderTools ? items : items.filter((item) => item.kind !== 'tool')

  // 该轮存在组（挂载点 + 至少一条推理或工具）时，所有 assistant-step 的回复
  // 都过滤掉 reasoning，避免与组内推理重复。
  const turnGrouped = React.useMemo(
    () => turnHasAssistant(order, nodeStore, turn),
    [order, nodeStore, turn],
  )
  const hasGroup = anchor && (reasoning.length > 0 || renderableTools.length > 0)

  const groupKey =
    sessionId !== undefined && turn !== undefined ? `${sessionId}:${turn}` : null
  const explicitOpen = useCollapse(groupKey)
  const open = groupKey === null ? true : explicitOpen ?? (running || interrupted)

  // 流式期间用户可能展开过过程组；回合结束后回到默认折叠，避免中间正文
  // （进度说明）一直占着结论区。结束后用户再点开则保持展开。
  const wasRunning = React.useRef(running)
  React.useEffect(() => {
    if (wasRunning.current && !running && groupKey !== null) setCollapse(groupKey, false)
    wasRunning.current = running
  }, [running, groupKey])

  const replyNode = React.useMemo(() => {
    // 非最后一步的正文都是过程，不单独显示。
    if (!isLastStep) return null
    // 运行中：最后一段正文只是「进度说明」，还不是结论。过程组已展开并接管
    // 全部正文，这里不再占结论位，否则正文会偏离到结论输出位置（截图问题）。
    if (running && hasGroup) return null
    // 过程组已接管 reasoning / tool-call / 中间正文，回复块只保留最后一段正文
    // （结论）。过滤后为空就返回 null，避免空回复块占高度。
    const textBlocks = (Array.isArray(data.blocks) ? data.blocks : []).filter(
      (block: any) => block?.kind === 'text' && typeof block?.text === 'string' && block.text.trim() !== '',
    )
    const lastText = textBlocks.at(-1)
    if (lastText === undefined) return null
    return { ...node, data: { ...data, blocks: [lastText] } }
  }, [node, data, isLastStep, running, hasGroup])

  if (AssistantView === undefined) return HIDDEN

  const reply = replyNode === null ? null : (
    <AssistantView
      node={replyNode}
      useTurnData={useTurnData}
      openFile={openFile}
      renderMessageImages={renderMessageImages}
      fileMentions={fileMentions}
      t={t}
    />
  )

  if (!hasGroup) return reply ?? HIDDEN

  const count = renderableTools.length + reasoning.length
  const title = running
    ? renderableTools.length > 0
      ? `正在处理 · ${renderableTools.length} 项`
      : '思考中…'
    : `已完成 · ${renderableTools.length + reasoning.length} 项`

  return (
    <>
      <div className="wx-process-group" data-open={open || undefined} data-running={running || undefined}>
        <button
          type="button"
          className="wx-process-group__header"
          aria-expanded={open}
          onClick={() => {
            if (groupKey !== null) setCollapse(groupKey, !open)
          }}
        >
          <span className="wx-process-group__icon" aria-hidden="true">
            <GroupIcon name={renderableTools[0]?.name ?? ''} running={running} />
          </span>
          <span className="wx-process-group__chevron" aria-hidden="true">
            {open ? <P.IconChevronUpOutline14 size={14} /> : <P.IconChevronDownOutline14 size={14} />}
          </span>
          <span className="wx-process-group__title" data-running={running || undefined}>
            {title}
          </span>
        </button>

        {open && (
          <div className="wx-process-group__body">
            {visibleItems.map((item, index) =>
              item.kind === 'reasoning' ? (
                <GroupReasoning
                  key={`r:${item.nodeKey}:${item.blockIndex}`}
                  text={item.text}
                  running={running && index === visibleItems.length - 1}
                />
              ) : item.kind === 'text' ? (
                <div key={`x:${item.nodeKey}:${item.blockIndex}`} className="wx-process-group__text">
                  <span className="wx-process-group__textLabel">进度</span>
                  {item.text}
                </div>
              ) : (
                <GroupToolRow
                  key={`t:${item.key}`}
                  nodeKey={item.key}
                  useSession={useSession}
                  renderSlot={renderSlot}
                  t={t}
                  selectedCallId={props.selectedCallId}
                  cwd={props.cwd}
                  openFile={openFile}
                  inspectCall={props.inspectCall}
                  ToolCallTree={ToolCallTree}
                  useHostDescription={useHostDescription}
                />
              ),
            )}
          </div>
        )}
      </div>

      {/* 结论与过程组同级：过程组折叠后，结论仍是独立、完整的正文块，
          不会被误读成「组内最后一条进度」。 */}
      {reply !== null && <div className="wx-answer">{reply}</div>}
    </>
  )
}

/* ------------------------------------------------------------------ *
 * tool-call 遮蔽渲染器：属于已渲染过程组的行不重复渲染
 * ------------------------------------------------------------------ */

function ToolCallProxy(props: NodeRendererProps): React.JSX.Element | null {
  const {
    node,
    useSession,
    t,
    selectedCallId,
    cwd,
    openFile,
    inspectCall,
    renderSlot,
    AssistantView,
    ToolCallTree,
    useHostDescription,
  } = props
  const coordinates = React.useMemo(() => readCoordinates(node), [node])
  // 记录 tool-call 座位自己的 renderSlot，供过程组内的 GroupToolRow 复用
  // （否则工具行会回退成 GenericToolCard，显示原始输出）。
  rememberToolRenderSlot(node.data?.root?.callId ?? '', renderSlot)
  const canRenderTools = ToolCallTree !== undefined && typeof renderSlot === 'function'
  const grouped = useSession((snapshot: any): boolean => {
    if (!canRenderTools || AssistantView === undefined) return false
    if (coordinates.turn === undefined) return false
    const order: readonly string[] = snapshot.chat?.order ?? []
    const store: any = snapshot.chat?.nodes
    return turnHasAssistant(order, store, coordinates.turn)
  })
  const displayNode = React.useMemo(() => withDisplayToolName(node), [node])
  const Tree = ToolCallTree
  if (Tree === undefined || grouped) return HIDDEN
  return (
    <Tree
      node={displayNode}
      renderSlot={renderSlot}
      t={t}
      selectedCallId={selectedCallId}
      cwd={cwd}
      openFile={openFile}
      inspectCall={inspectCall}
      useHostDescription={useHostDescription}
    />
  )
}

/* ------------------------------------------------------------------ *
 * 装配
 * ------------------------------------------------------------------ */

function mutateEntryChildren(
  slots: SlotsService,
  key: string,
  children: Record<string, unknown>,
): void {
  const entry = slots
    .entries('conversation.chat.node')
    .find((candidate) => candidate.options?.key === key && (candidate.options?.priority ?? 0) === -1)
  if (entry !== undefined) entry.children = children
}

export function apply(ctx: Context): void {
  const slots = ctx.slots as unknown as SlotsService
  const connection = ctx.get('connection') as { hostDescription?: HostDescriptionSource } | undefined
  const useHostDescription = makeHostDescriptionHook(connection?.hostDescription)

  // shared 对象按引用下发给两个遮蔽条目；ToolCallTree 晚到时就地补上。
  const shared: {
    AssistantView?: React.ComponentType<any>
    ToolCallTree?: React.ComponentType<any>
    useHostDescription: (selector: (description: any) => any) => any
  } = { useHostDescription }

  // 等 conversation.chat.node 声明就绪（ui-conversation 应用）再登记遮蔽，
  // 避免插件并发应用时 register 命中「slot未声明」。
  slots.inject('conversation.chat.node', () => {
    const entryOf = (key: string): React.ComponentType<any> | undefined =>
      slots.entries('conversation.chat.node').find((entry) => entry.options?.key === key)?.component

    const AssistantView = entryOf('assistant-step')
    if (AssistantView === undefined) return undefined
    shared.AssistantView = AssistantView

    // 1) 遮蔽 assistant-step：自绘过程组 + 原回复。
    slots.register(
      {
        name: 'conversation.chat.node',
        key: 'assistant-step',
        priority: -1,
        locale: 'conversation',
        children: {},
        inject: () => shared,
      },
      AssistantGroupView as never,
    )
    mutateEntryChildren(slots, 'assistant-step', {
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    })

    // 2) 遮蔽 tool-call：组内行由过程组渲染，这里只兜底未分组的情形。
    //    ui-tool 可能晚于本插件应用：先试一次，未命中就订阅该 slot 的登记变化，
    //    等 tool-call 条目出现再登记。
    const tryTool = (): boolean => {
      if (shared.ToolCallTree !== undefined) return true
      const ToolCallTree = entryOf('tool-call')
      if (ToolCallTree === undefined) return false
      shared.ToolCallTree = ToolCallTree
      slots.register(
        {
          name: 'conversation.chat.node',
          key: 'tool-call',
          priority: -1,
          locale: 'conversation',
          children: {},
          inject: () => shared,
        },
        ToolCallProxy as never,
      )
      mutateEntryChildren(slots, 'tool-call', {
        'tool.call.toolview': { kind: 'keyed', scope: 'session' },
      })
      return true
    }

    if (tryTool()) return undefined
    const dispose = slots.subscribe('conversation.chat.node', () => {
      if (tryTool()) dispose()
    })
    return dispose
  })
}
