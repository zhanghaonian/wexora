/**
 * Wexora 对话过程展示：运行中完整过程在上、结论在下；完成后自动折叠过程只留结论。
 *
 * 结构约束（针对「思考跑到结论下方」与「完成后只显示结论」）：
 *   1. 每个 turn 只在「逻辑上第一个 assistant-step」座位渲染一个完整块：
 *      上方是过程组（思考 + 非结论过程正文 + 工具），下方是最终结论（结论步骤的 text/image）；
 *      其他 assistant-step 座位与该轮已被接管的 tool-call 座位全部返回 HIDDEN，
 *      从结构上保证过程永远在结论上方，不会出现思考夹在结论下面。
 *   2. 组内每个步骤先排 reasoning、再排进度正文与工具（兼容后端 blocks=[text, reasoning]）；
 *      最终结论步骤的 text 不进入过程组，只出现在下方结论区，避免结论重复或混入过程。
 *   3. 回合运行中过程组默认展开；回合结束（turnRunning 由 true → false）自动折叠为摘要行，
 *      用户点击组头仍可随时展开回看完整过程；不提供三档切换器。
 */

import React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import * as P from '@deepseek-ai/dsh-client-ui-primitives'
import { getCurrentSession } from '@/features/preview/right-panel-store'
import { registerWexoraToolViews } from './tool-cards'
import { registerMessageActions } from './message-actions'
import { registerFileEditToolViews } from './wexora-diff'
import { registerComposerModelSelect } from './composer-model-select'
import { registerApprovalCard } from './approval-card'
import { registerSteerStatus } from './steer-status'
import { registerQuestionCard } from './question-card'
import { registerPlanReviewCard } from './plan-review-card'
import { registerComposerDraftBridge } from './composer-draft-host'
import { registerContextCompact } from './context-compact'
import { AssistantBlocksView } from './wexora-markdown'
import { useT } from '@/features/i18n-bridge'
import { installWexoraLocales } from '@/features/wexora-locales'
import { WEXORA_CHAT_NS } from './locales'
import { sameTurnSelection, turnKeysOf, type TurnNodeSelection } from './process-group-meta'
import {
  assistantTurnsOf,
  collectTurnProcessItems,
  coordinatesOf,
  pickConclusionNodeKey,
  selectConclusionBlocks,
  toolsByStepForTurn,
  type ProcessItem,
  type StepInput,
} from './process-view-utils'

/** cordis 服务依赖（服务名，不是包名）。 */
export const inject = ['slots', 'connection', 'locale', 'sessions'] as const

/* ------------------------------------------------------------------ *
 * 局部类型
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

/** 遮蔽渲染器的空输出：配合 CSS 隐藏整个 flowItem，不产生 flex gap 空白。 */
const HIDDEN: React.JSX.Element = <span aria-hidden="true" className="wx-hidden-seat" />

interface NodeRendererProps {
  node: ChatNode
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
  AssistantView?: React.ComponentType<any>
  ToolCallTree?: React.ComponentType<any>
  useHostDescription: (selector: (description: any) => any) => any
}

/* ------------------------------------------------------------------ *
 * 过程组开合状态（按 session + turn 记忆用户手动覆盖，无档位概念）
 * ------------------------------------------------------------------ */

type Listener = () => void
const collapseState = new Map<string, boolean>()
const collapseListeners = new Set<Listener>()
let collapseVersion = 0

function subscribeCollapse(listener: Listener): () => void {
  collapseListeners.add(listener)
  return () => {
    collapseListeners.delete(listener)
  }
}

function setCollapse(key: string, value: boolean): void {
  if (collapseState.get(key) === value) return
  if (!collapseState.has(key) && collapseState.size >= 300) {
    const oldest = collapseState.keys().next().value
    if (oldest !== undefined) collapseState.delete(oldest)
  }
  collapseState.set(key, value)
  collapseVersion += 1
  for (const listener of [...collapseListeners]) listener()
}

function useExplicitOpen(key: string | null): boolean | undefined {
  React.useSyncExternalStore(subscribeCollapse, () => collapseVersion)
  return key === null ? undefined : collapseState.get(key)
}

/* ------------------------------------------------------------------ *
 * tool-call 座位的 renderSlot 捕获（保证工具卡片拿到正确的 keyed toolview）
 * ------------------------------------------------------------------ */

type RenderSlotFn = NodeRendererProps['renderSlot']

const toolRenderSlots = new Map<string, RenderSlotFn>()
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

function rememberToolRenderSlot(callId: string, renderSlot: RenderSlotFn): void {
  if (callId.length === 0 || typeof renderSlot !== 'function') return
  if (toolRenderSlots.get(callId) === renderSlot) return
  if (!toolRenderSlots.has(callId) && toolRenderSlots.size >= 600) {
    const oldest = toolRenderSlots.keys().next().value
    if (oldest !== undefined) toolRenderSlots.delete(oldest)
  }
  toolRenderSlots.set(callId, renderSlot)
  if (toolSlotScheduled) return
  toolSlotScheduled = true
  queueMicrotask(() => {
    toolSlotScheduled = false
    toolSlotVersion += 1
    for (const listener of [...toolSlotListeners]) listener()
  })
}

/* ------------------------------------------------------------------ *
 * hostDescription hook（ToolCallTree 需要）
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
 * 展示子组件：组图标、推理行、工具行
 * ------------------------------------------------------------------ */

function GroupIcon({ name, running }: { name: string; running: boolean }): React.JSX.Element {
  const lower = name.toLowerCase()
  if (running && lower === '') return <P.IconThinkOutline14 size={14} />
  if (lower.includes('read') || lower.includes('fetch') || lower.includes('browse')) return <P.IconBrowseOutline16 size={14} />
  if (lower.includes('search') || lower.includes('grep')) return <P.IconSearchOutline16 size={14} />
  if (lower.includes('edit') || lower.includes('write') || lower.includes('str')) return <P.IconEditOutline16 size={14} />
  if (lower.includes('bash') || lower.includes('command') || lower.includes('shell') || lower.includes('pwsh')) return <P.IconApiOutline14 size={14} />
  if (lower.includes('web')) return <P.IconGlobeOutline14 size={14} />
  if (lower.includes('agent') || lower.includes('subagent')) return <P.IconAgentPresetOutline16 size={14} />
  if (lower.includes('question') || lower.includes('ask')) return <P.IconQuestionOutline14 size={14} />
  if (lower.includes('todo') || lower.includes('task')) return <P.IconChecklistOutline14 size={14} />
  return <P.IconThinkOutline14 size={14} />
}

function latestLine(text: string): string {
  const visible = text.trimEnd()
  const newline = visible.lastIndexOf('\n')
  return newline === -1 ? visible : visible.slice(newline + 1)
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

function GroupReasoning({ text, running }: { text: string; running: boolean }): React.JSX.Element {
  const localeT = useT(WEXORA_CHAT_NS)
  const [expanded, setExpanded] = React.useState(true)
  const summaryRef = React.useRef<HTMLSpanElement | null>(null)
  const summary = running ? latestLine(text) : firstNonEmptyLine(text)

  React.useEffect(() => {
    if (!running || typeof requestAnimationFrame !== 'function') return undefined
    const frame = requestAnimationFrame(() => {
      const element = summaryRef.current
      if (element === null) return
      element.scrollLeft = Math.max(0, element.scrollWidth - element.clientWidth)
    })
    return () => cancelAnimationFrame(frame)
  }, [running, summary])

  return (
    <div className="wx-group-reasoning" data-state={running ? 'running' : 'ok'}>
      <P.DisclosureRow
        icon={<P.IconThinkOutline14 size={14} />}
        title={localeT('thinking')}
        open={expanded}
        expandable
        expandOnRowClick
        onToggle={() => setExpanded((value) => !value)}
        collapsedContent={
          summary === '' ? undefined : (
            <span ref={summaryRef} className="wx-group-reasoning__summary" data-follow-end={running || undefined}>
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
  renderSlot: RenderSlotFn
  t: NodeRendererProps['t']
  selectedCallId?: string
  cwd?: string
  openFile: NodeRendererProps['openFile']
  inspectCall: NodeRendererProps['inspectCall']
  ToolCallTree?: React.ComponentType<any>
  useHostDescription: NodeRendererProps['useHostDescription']
}): React.JSX.Element | null {
  const { nodeKey, useSession, ToolCallTree } = props
  React.useSyncExternalStore(subscribeToolSlots, toolSlotsVersion)
  const node = useSession((snapshot: any): ChatNode | undefined => snapshot.chat.nodes?.get(nodeKey))
  const callId = node?.data?.root?.callId ?? nodeKey.replace(/^\d+:tool-call/, '')
  const renderSlot = toolRenderSlots.get(callId) ?? props.renderSlot
  const Tree = ToolCallTree
  if (node === undefined || Tree === undefined) return null
  return (
    <Tree
      node={node}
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

const GroupReasoningMemo = React.memo(GroupReasoning)
const GroupToolRowMemo = React.memo(GroupToolRow)

/* ------------------------------------------------------------------ *
 * assistant-step 渲染器：组在上、结论在下；完成后自动折叠组
 * ------------------------------------------------------------------ */

export function AssistantGroupView(props: NodeRendererProps): React.JSX.Element {
  const {
    node,
    sessionId,
    useSession,
    t,
    openFile,
    renderMessageImages,
    renderSlot,
    ToolCallTree,
    useHostDescription,
  } = props
  const turn = coordinatesOf(node).turn

  const selection = useSession(
    (snapshot: any): TurnNodeSelection => {
      const ord: readonly string[] = snapshot.chat?.order ?? []
      const store: any = snapshot.chat?.nodes
      const keys = turnKeysOf(ord, store, turn)
      return {
        keys,
        nodes: keys.map((key) => store?.get(key)),
        blocks: keys.map((key) => (store?.get(key) as ChatNode | undefined)?.data?.blocks),
        statuses: keys.map((key) => {
          const item = store?.get(key) as
            | { location?: { turn?: { status?: unknown } }; data?: { status?: unknown } }
            | undefined
          return item?.location?.turn?.status ?? item?.data?.status
        }),
      }
    },
    sameTurnSelection,
  ) as TurnNodeSelection
  const turnRunning = useSession((snapshot: any) => Boolean(snapshot?.running))

  const nodeStore = React.useMemo(
    () => new Map<string, ChatNode>(selection.keys.map((key, index) => [key, selection.nodes[index] as ChatNode])),
    [selection],
  )
  const order = selection.keys

  const stepInputs = React.useMemo<StepInput[]>(() => {
    const list: StepInput[] = []
    for (const n of nodeStore.values()) {
      if (n?.kind !== 'assistant-step') continue
      list.push({
        nodeKey: n.key,
        step: coordinatesOf(n).step ?? 0,
        blocks: Array.isArray(n.data?.blocks) ? n.data.blocks : [],
      })
    }
    return list.sort((a, b) => a.step - b.step)
  }, [nodeStore])

  // 锚点：逻辑上第一个 assistant-step；只有锚点座位渲染「过程组 + 结论」，其余座位隐藏。
  const anchorNodeKey = stepInputs[0]?.nodeKey ?? node.key
  const conclusionNodeKey = useMemoPickConclusion(stepInputs)
  const conclusionLiveNode = conclusionNodeKey !== undefined ? nodeStore.get(conclusionNodeKey) : undefined
  const conclusionBlocks = React.useMemo(() => {
    const raw = conclusionLiveNode?.data?.blocks
    return selectConclusionBlocks(Array.isArray(raw) ? raw : [])
  }, [conclusionLiveNode?.data?.blocks])

  const canRenderTools = ToolCallTree !== undefined && typeof renderSlot === 'function'
  const toolsByStep = React.useMemo(
    () => (canRenderTools && turn !== undefined ? toolsByStepForTurn(order, nodeStore, turn) : new Map<number, never>()),
    [order, nodeStore, turn, canRenderTools],
  )
  const processItems = React.useMemo(
    () => collectTurnProcessItems(stepInputs, conclusionNodeKey, toolsByStep),
    [stepInputs, conclusionNodeKey, toolsByStep],
  )

  const localeT = useT(WEXORA_CHAT_NS)
  const effectiveSessionId = sessionId ?? getCurrentSession()
  const groupKey = effectiveSessionId !== undefined && turn !== undefined ? `${effectiveSessionId}:${turn}` : null
  const explicitOpen = useExplicitOpen(groupKey)
  const interrupted = dataInterrupted(conclusionLiveNode, nodeStore, turn)
  const defaultOpen = turnRunning
  const open = explicitOpen ?? defaultOpen

  // 回合结束（running true → false）强制回到折叠态，只留结论；用户仍可再手动展开。
  const wasRunningRef = React.useRef(turnRunning)
  React.useEffect(() => {
    if (wasRunningRef.current && !turnRunning && groupKey !== null) {
      setCollapse(groupKey, false)
    }
    wasRunningRef.current = turnRunning
  }, [turnRunning, groupKey])

  const firstToolName = React.useMemo(() => {
    const tool = processItems.find((item): item is Extract<ProcessItem, { kind: 'tool' }> => item.kind === 'tool')
    return tool?.name ?? ''
  }, [processItems])

  if (node.key !== anchorNodeKey) return HIDDEN

  const conclusion = conclusionBlocks.length > 0 ? (
    <div className="wx-answer">
      <AssistantBlocksView
        blocks={conclusionBlocks}
        streaming={turnRunning}
        interrupted={interrupted}
        renderMessageImages={renderMessageImages}
        openFile={openFile}
        cwd={props.cwd}
        sessionId={effectiveSessionId}
      />
    </div>
  ) : null

  if (processItems.length === 0) return conclusion ?? HIDDEN

  const title = interrupted
    ? localeT('interrupted')
    : turnRunning
      ? localeT('processing2')
      : localeT('done')
  const toolCount = processItems.filter((item) => item.kind === 'tool').length
  const reasoningCount = processItems.filter((item) => item.kind === 'reasoning').length
  const summaryText =
    toolCount > 0 || reasoningCount > 0
      ? localeT('groupCounts', { tools: toolCount, reasoning: reasoningCount })
      : localeT('processRecordsSummary')

  const lastProcessItemKey = processItems[processItems.length - 1]?.key

  return (
    <>
      <div
        className="wx-process-group"
        data-open={open || undefined}
        data-running={turnRunning || undefined}
        data-interrupted={interrupted || undefined}
      >
        <P.DisclosureRow
          icon={<GroupIcon name={firstToolName} running={turnRunning} />}
          title={title}
          titleClassName={interrupted ? 'wx-pgroup-title--interrupted' : undefined}
          open={open}
          expandable
          expandOnRowClick
          onToggle={() => {
            if (groupKey !== null) setCollapse(groupKey, !open)
          }}
          collapsedContent={
            summaryText.length > 0 ? (
              <span className="wx-dsummary-wrap">
                <span className="wx-dsep" aria-hidden="true" />
                <span className="wx-dsummary">{summaryText}</span>
              </span>
            ) : undefined
          }
        >
          <div className="wx-process-group__body">
            {processItems.map((item) => {
              if (item.kind === 'reasoning') {
                return (
                  <GroupReasoningMemo
                    key={item.key}
                    text={item.text}
                    running={turnRunning && item.key === lastProcessItemKey}
                  />
                )
              }
              if (item.kind === 'blocks') {
                return (
                  <div key={item.key} className="wx-process-group__progress">
                    <AssistantBlocksView
                      blocks={item.blocks}
                      streaming={turnRunning && item.key === lastProcessItemKey}
                      renderMessageImages={renderMessageImages}
                      openFile={openFile}
                      cwd={props.cwd}
                      sessionId={effectiveSessionId}
                    />
                  </div>
                )
              }
              return (
                <GroupToolRowMemo
                  key={item.key}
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
              )
            })}
          </div>
        </P.DisclosureRow>
      </div>
      {conclusion}
    </>
  )
}

function useMemoPickConclusion(stepInputs: readonly StepInput[]): string | undefined {
  return React.useMemo(() => pickConclusionNodeKey(stepInputs), [stepInputs])
}

function dataInterrupted(conclusionNode: ChatNode | undefined, nodeStore: Map<string, ChatNode>, turn: number | undefined): boolean {
  if (conclusionNode?.data?.status === 'interrupted') return true
  if (turn === undefined) return false
  for (const n of nodeStore.values()) {
    if (n?.kind === 'assistant-step' && coordinatesOf(n).turn === turn && n.data?.status === 'interrupted') return true
  }
  return false
}

/* ------------------------------------------------------------------ *
 * tool-call 遮蔽渲染器：由过程组接管的工具在这里隐藏
 * ------------------------------------------------------------------ */

function ToolCallProxy(props: NodeRendererProps): React.JSX.Element {
  const {
    node,
    useSession,
    t,
    selectedCallId,
    cwd,
    openFile,
    inspectCall,
    renderSlot,
    ToolCallTree,
    useHostDescription,
  } = props
  const callId = node.data?.root?.callId ?? ''
  React.useEffect(() => {
    rememberToolRenderSlot(callId, renderSlot)
  }, [callId, renderSlot])

  const canRenderTools = ToolCallTree !== undefined && typeof renderSlot === 'function'
  const grouped = useSession((snapshot: any): boolean => {
    if (!canRenderTools) return false
    const toolTurn = coordinatesOf(node).turn
    if (toolTurn === undefined) return false
    return assistantTurnsOf(snapshot.chat?.order ?? [], snapshot.chat?.nodes).has(toolTurn)
  })
  const Tree = ToolCallTree
  if (Tree === undefined || grouped) return HIDDEN
  return (
    <Tree
      node={node}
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
  installWexoraLocales(ctx)
  registerWexoraToolViews(ctx)
  registerMessageActions(ctx)
  registerFileEditToolViews(ctx)
  registerComposerModelSelect(ctx)
  registerApprovalCard(ctx)
  registerSteerStatus(ctx)
  registerPlanReviewCard(ctx)
  registerQuestionCard(ctx)
  registerContextCompact(ctx)
  registerComposerDraftBridge(ctx)

  const slots = ctx.slots as unknown as SlotsService
  const connection = ctx.get('connection') as { hostDescription?: HostDescriptionSource } | undefined
  const useHostDescription = makeHostDescriptionHook(connection?.hostDescription)

  const shared: {
    AssistantView?: React.ComponentType<any>
    ToolCallTree?: React.ComponentType<any>
    useHostDescription: (selector: (description: any) => any) => any
  } = { useHostDescription }

  slots.inject('conversation.chat.node', () => {
    const entryOf = (key: string): React.ComponentType<any> | undefined =>
      slots.entries('conversation.chat.node').find((entry) => entry.options?.key === key)?.component

    const AssistantView = entryOf('assistant-step')
    if (AssistantView === undefined) return undefined
    shared.AssistantView = AssistantView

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
