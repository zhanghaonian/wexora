/**
 * bot 工作项（P1）：bot 级、跨会话、事件溯源。
 *
 * 存储：`data/bot-items/<botId>/items.json`（快照 + 索引）+
 * `events.jsonl`（追加式事件流）。与会话级 `tasks.ts` 无关。
 *
 * 状态机：
 *   planned ──► working ──► waiting ──► working
 *      │           │  └────► needs_you ──► working / waiting / canceled
 *      │           └───────► done / canceled
 *      └───────────────────► canceled
 *   done / canceled ──(reopen)──► planned / working
 *
 * 限制（对齐 Orca，防单条撑爆）：
 *   title 200 / description 20k / doneMeans 2k / comment 8k /
 *   wait 200 / links 1000 / list page 50（最大 100）/ events page 50。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'
import { auditLog } from './audit.js'

// ------------------------------------------------------------------ 类型

export type BotItemStatus = 'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled'
export type BotItemChatKind = 'home' | 'chat' | 'thread' | 'automation' | 'worker' | 'room'
export type BotItemEventKind =
  | 'made' | 'edited' | 'status' | 'commented' | 'linked'
  | 'reassigned' | 'snoozed' | 'unsnoozed' | 'wait_ended' | 'removed'
export type BotItemLinkKind = 'dispatch' | 'pr' | 'url' | 'file' | 'automation'

export type BotItemActor =
  | { kind: 'bot'; botId: string; chatId: string }
  | { kind: 'owner'; device?: string }
  | { kind: 'system'; why: string }

export interface BotItemLink {
  itemUid: string
  kind: BotItemLinkKind
  ref: string
  addedEvent: number
}

export interface BotItem {
  uid: string
  /** 每个 bot 内自增。 */
  number: number
  ownerBotId: string
  /** 产生它的会话。 */
  chatId: string
  source: { kind: BotItemChatKind; title: string | null }
  madeBy: { botId: string; chatId: string } | null
  title: string
  description?: string
  doneMeans?: string
  status: BotItemStatus
  assignee: { kind: 'bot'; botId: string } | { kind: 'owner' }
  /** Needs you 的提问事件。 */
  questionEvent?: number
  /** Needs you 的建议回复。 */
  questionOptions?: string[]
  /** Waiting 的原因事件。 */
  waitEvent?: number
  closeNote?: string
  snoozedUntil?: number
  /** 乐观并发版本。 */
  version: number
  lastEventId: number
  lastActivityAt: number
  createdAt: number
  updatedAt: number
  closedAt?: number
}

export interface BotItemEvent {
  id: number
  itemUid: string
  kind: BotItemEventKind
  actor: BotItemActor
  data: Record<string, unknown>
  createdAt: number
}

// ------------------------------------------------------------------ 常量

const LIMITS = {
  title: 200,
  description: 20_000,
  doneMeans: 2_000,
  comment: 8_000,
  wait: 200,
  links: 1_000,
  page: 50,
  maxPage: 100,
  events: 50,
} as const

const STATUSES: readonly BotItemStatus[] = [
  'planned',
  'working',
  'waiting',
  'needs_you',
  'done',
  'canceled',
]

const LINK_KINDS: readonly BotItemLinkKind[] = ['dispatch', 'pr', 'url', 'file', 'automation']

/** 允许的状态转换；done / canceled 可 reopen。 */
const TRANSITIONS: Record<BotItemStatus, readonly BotItemStatus[]> = {
  planned: ['working', 'canceled'],
  working: ['waiting', 'needs_you', 'done', 'canceled'],
  waiting: ['working', 'canceled'],
  needs_you: ['working', 'waiting', 'canceled'],
  done: ['planned', 'working'],
  canceled: ['planned', 'working'],
}

function nowMs(): number {
  return Date.now()
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function newUid(): string {
  return `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function statusOf(value: unknown, fallback: BotItemStatus = 'planned'): BotItemStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value)
    ? (value as BotItemStatus)
    : fallback
}

function linkKindOf(value: unknown): BotItemLinkKind {
  return typeof value === 'string' && (LINK_KINDS as readonly string[]).includes(value)
    ? (value as BotItemLinkKind)
    : 'url'
}

/** 状态机校验；非法转换抛 `bad-request`。 */
function assertTransition(from: BotItemStatus, to: BotItemStatus): void {
  if (from === to) return
  if (TRANSITIONS[from].includes(to)) return
  throw new RpcFailure('bad-request', `invalid item status transition: ${from} -> ${to}`, {
    issues: [`invalid status transition: ${from} -> ${to}`],
  })
}

// ------------------------------------------------------------------ 服务

/** BotItemService 需要的会话能力（由 index.ts 注入）。 */
export interface BotItemHooks {
  /** 向会话发一条用户消息（回答 / handoff 唤醒 bot）。 */
  wake?(sessionId: string, text: string): void
  /** 取 bot 的 Home Chat sessionId（改派唤醒用）。 */
  homeChat?(botId: string): string | undefined
  /** owner 回答后回调（connector 授权自动加成员用）。 */
  onAnswer?(item: BotItem, answer: string): void
}

export class BotItemService {
  private readonly root = path.join(ensureDataDir(), 'bot-items')
  /** botId -> items（快照，内存索引）。 */
  private readonly items = new Map<string, BotItem[]>()
  /** botId -> events（追加式事件流，内存索引）。 */
  private readonly events = new Map<string, BotItemEvent[]>()
  private readonly nextNumbers = new Map<string, number>()
  /** itemUid -> botId（跨 bot 定位用）。 */
  private readonly index = new Map<string, string>()

  constructor(private readonly hooks: BotItemHooks = {}) {
    this.loadAll()
  }

  // ---------------------------------------------------------------- 存储

  private botDir(botId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(botId)) {
      throw new RpcFailure('bad-request', `invalid bot id: ${botId}`, { botId })
    }
    return path.join(this.root, botId)
  }

  private loadAll(): void {
    let botIds: string[] = []
    try {
      botIds = fs.readdirSync(this.root)
    } catch {
      return
    }
    for (const botId of botIds) {
      if (!/^[A-Za-z0-9_-]+$/.test(botId)) continue
      try {
        const raw = fs.readFileSync(path.join(this.botDir(botId), 'items.json'), 'utf8')
        const parsed = JSON.parse(raw) as { items?: BotItem[]; nextNumber?: number }
        const rows = Array.isArray(parsed.items) ? parsed.items : []
        this.items.set(botId, rows)
        // 兼容早期 items.json 没有 nextNumber 的情况：按已有编号取最大值，
        // 避免新 item 的 number 与旧记录撞号。
        const maxNumber = rows.reduce(
          (max, item) => Math.max(max, typeof item.number === 'number' ? item.number : 0),
          0,
        )
        const storedNumber =
          typeof parsed.nextNumber === 'number' && Number.isFinite(parsed.nextNumber)
            ? Math.floor(parsed.nextNumber)
            : 0
        this.nextNumbers.set(botId, Math.max(storedNumber, maxNumber))
        for (const item of rows) this.index.set(item.uid, botId)
      } catch {
        /* 没有 items.json：该 bot 还没有工作项 */
      }
      try {
        const text = fs.readFileSync(path.join(this.botDir(botId), 'events.jsonl'), 'utf8')
        const rows: BotItemEvent[] = []
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (trimmed.length === 0) continue
          try {
            rows.push(JSON.parse(trimmed) as BotItemEvent)
          } catch {
            /* 跳过损坏行 */
          }
        }
        this.events.set(botId, rows)
        // 崩溃窗口：事件已 append 但 items.json 还没 persist 时，用事件流里的
        // 最大 id 回填 lastEventId，避免新事件复用旧 id。
        const maxEventByItem = new Map<string, number>()
        for (const event of rows) {
          if (typeof event.id !== 'number' || typeof event.itemUid !== 'string') continue
          maxEventByItem.set(event.itemUid, Math.max(maxEventByItem.get(event.itemUid) ?? 0, event.id))
        }
        for (const item of this.items.get(botId) ?? []) {
          const maxEvent = maxEventByItem.get(item.uid)
          if (maxEvent !== undefined && maxEvent > item.lastEventId) item.lastEventId = maxEvent
        }
      } catch {
        this.events.set(botId, [])
      }
    }
  }

  private persist(botId: string): void {
    const rows = this.items.get(botId) ?? []
    safeAtomicWriteFileSync(
      path.join(this.botDir(botId), 'items.json'),
      JSON.stringify({ items: rows, nextNumber: this.nextNumbers.get(botId) ?? 0 }),
      `bot-items-${botId}`,
    )
  }

  private appendEvent(
    botId: string,
    item: BotItem,
    kind: BotItemEventKind,
    actor: BotItemActor,
    data: Record<string, unknown>,
  ): BotItemEvent {
    const events = this.events.get(botId) ?? []
    const event: BotItemEvent = {
      id: item.lastEventId + 1,
      itemUid: item.uid,
      kind,
      actor,
      data,
      createdAt: nowMs(),
    }
    events.push(event)
    this.events.set(botId, events)
    item.lastEventId = event.id
    item.lastActivityAt = event.createdAt
    item.updatedAt = event.createdAt
    item.version += 1
    try {
      fs.mkdirSync(this.botDir(botId), { recursive: true })
      fs.appendFileSync(path.join(this.botDir(botId), 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8')
    } catch (error) {
      console.warn(`[wexora-server] bot item 事件写入失败（${item.uid}）：`, error)
    }
    this.persist(botId)
    eventBus.publishMux('bot/item-changed', { type: 'bot/item-changed', botId, item, event })
    if (kind === 'status' && item.status === 'needs_you') {
      eventBus.publishMux('bot/needs-you', {
        type: 'bot/needs-you',
        botId,
        itemUid: item.uid,
        question: typeof data.question === 'string' ? data.question : '',
      })
    }
    return event
  }

  /** 从磁盘重建内存索引（备份恢复后）。 */
  reload(): void {
    this.items.clear()
    this.events.clear()
    this.nextNumbers.clear()
    this.index.clear()
    this.loadAll()
  }

  // ---------------------------------------------------------------- 读面

  list(
    botId: string,
    options?: { status?: BotItemStatus; limit?: number; cursor?: number; includeSnoozed?: boolean },
  ): { items: BotItem[]; hasMore: boolean } {
    const rows = [...(this.items.get(botId) ?? [])]
    const status = options?.status
    let filtered = status === undefined ? rows : rows.filter((item) => item.status === status)
    // Needs you 默认隐藏 snooze 到未来的 item；详情 / 全量列表可传 includeSnoozed。
    if (status === 'needs_you' && options?.includeSnoozed !== true) {
      const now = nowMs()
      filtered = filtered.filter((item) => item.snoozedUntil === undefined || item.snoozedUntil <= now)
    }
    filtered.sort((left, right) => right.lastActivityAt - left.lastActivityAt)
    const limit = Math.min(
      LIMITS.maxPage,
      Math.max(1, typeof options?.limit === 'number' ? Math.floor(options.limit) : LIMITS.page),
    )
    const cursor = typeof options?.cursor === 'number' && Number.isFinite(options.cursor)
      ? Math.max(0, Math.floor(options.cursor))
      : 0
    const page = filtered.slice(cursor, cursor + limit)
    return { items: page, hasMore: cursor + limit < filtered.length }
  }

  /** A-9：跨 bot 汇总工作项（供任务中心统一视图消费）。 */
  allItems(limit = 500): Array<{ botId: string; item: BotItem }> {
    const out: Array<{ botId: string; item: BotItem }> = []
    const cap = Math.max(1, Math.floor(limit))
    for (const [botId, rows] of this.items.entries()) {
      for (const item of rows) {
        out.push({ botId, item })
        if (out.length >= cap) return out
      }
    }
    return out
  }


  get(itemUid: string): { item: BotItem; botId: string } {
    const botId = this.index.get(itemUid)
    if (botId === undefined) {
      throw new RpcFailure('item-not-found', `item "${itemUid}" not found`, { itemUid })
    }
    const item = (this.items.get(botId) ?? []).find((row) => row.uid === itemUid)
    if (item === undefined) {
      throw new RpcFailure('item-not-found', `item "${itemUid}" not found`, { itemUid })
    }
    return { item, botId }
  }

  eventsFor(itemUid: string, limit = LIMITS.events): BotItemEvent[] {
    // B-4：item 被 remove 后快照与 index 已删，但审计事件仍在——允许按事件流定位 botId。
    let botId = this.index.get(itemUid)
    if (botId === undefined) {
      for (const [candidate, rows] of this.events) {
        if (rows.some((event) => event.itemUid === itemUid)) {
          botId = candidate
          break
        }
      }
    }
    if (botId === undefined) {
      throw new RpcFailure('item-not-found', `item "${itemUid}" not found`, { itemUid })
    }
    const rows = (this.events.get(botId) ?? []).filter((event) => event.itemUid === itemUid)
    return rows.slice(-Math.max(1, Math.min(LIMITS.events, limit)))
  }

  linksFor(itemUid: string): BotItemLink[] {
    const { botId } = this.get(itemUid)
    const links: BotItemLink[] = []
    for (const event of this.events.get(botId) ?? []) {
      if (event.itemUid !== itemUid || event.kind !== 'linked') continue
      const kind = event.data.kind
      const ref = event.data.ref
      if (typeof kind !== 'string' || typeof ref !== 'string') continue
      links.push({ itemUid, kind: linkKindOf(kind), ref, addedEvent: event.id })
    }
    return links.slice(-LIMITS.links)
  }

  // ---------------------------------------------------------------- 写面

  create(input: {
    botId: string
    chatId: string
    title: string
    description?: string
    doneMeans?: string
    source?: { kind: BotItemChatKind; title: string | null }
    madeBy?: { botId: string; chatId: string } | null
    actor?: BotItemActor
  }): { item: BotItem } {
    const title = clean(input.title, LIMITS.title)
    if (title.length === 0) {
      throw new RpcFailure('bad-request', 'title is required', { issues: ['title is required'] })
    }
    const now = nowMs()
    const number = (this.nextNumbers.get(input.botId) ?? 0) + 1
    this.nextNumbers.set(input.botId, number)
    const item: BotItem = {
      uid: newUid(),
      number,
      ownerBotId: input.botId,
      chatId: input.chatId,
      source: input.source ?? { kind: 'home', title: null },
      madeBy: input.madeBy ?? null,
      title,
      ...(input.description === undefined ? {} : { description: clean(input.description, LIMITS.description) }),
      ...(input.doneMeans === undefined ? {} : { doneMeans: clean(input.doneMeans, LIMITS.doneMeans) }),
      status: 'planned',
      assignee: { kind: 'owner' },
      version: 0,
      lastEventId: 0,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    }
    const rows = this.items.get(input.botId) ?? []
    rows.push(item)
    this.items.set(input.botId, rows)
    this.index.set(item.uid, input.botId)
    this.appendEvent(
      input.botId,
      item,
      'made',
      input.actor ?? { kind: 'bot', botId: input.botId, chatId: input.chatId },
      { title, number },
    )
    return { item }
  }

  update(
    itemUid: string,
    patch: { title?: string; description?: string; doneMeans?: string },
    options?: { expectedVersion?: number; actor?: BotItemActor },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const changes: Record<string, unknown> = {}
    if (patch.title !== undefined) {
      const title = clean(patch.title, LIMITS.title)
      if (title.length === 0) throw new RpcFailure('bad-request', 'title must be non-blank', { issues: ['title'] })
      item.title = title
      changes.title = title
    }
    if (patch.description !== undefined) {
      item.description = clean(patch.description, LIMITS.description)
      changes.description = item.description
    }
    if (patch.doneMeans !== undefined) {
      item.doneMeans = clean(patch.doneMeans, LIMITS.doneMeans)
      changes.doneMeans = item.doneMeans
    }
    if (Object.keys(changes).length === 0) return { item }
    // 有实际变更才清 snooze；空更新不改状态（否则会出现「没写盘却丢了暂藏」）。
    item.snoozedUntil = undefined
    this.appendEvent(botId, item, 'edited', options?.actor ?? { kind: 'owner' }, changes)
    return { item }
  }

  status(
    itemUid: string,
    next: BotItemStatus,
    options?: { note?: string; waitReason?: string; expectedVersion?: number; actor?: BotItemActor },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const from = item.status
    assertTransition(from, next)
    item.status = next
    item.snoozedUntil = undefined
    const event = this.appendEvent(botId, item, 'status', options?.actor ?? { kind: 'owner' }, {
      from,
      to: next,
      ...(options?.note === undefined ? {} : { note: clean(options.note, LIMITS.comment) }),
      ...(options?.waitReason === undefined ? {} : { waitReason: clean(options.waitReason, LIMITS.wait) }),
    })
    if (next === 'waiting') {
      item.waitEvent = event.id
    }
    if (from === 'waiting' && next !== 'waiting') {
      this.appendEvent(botId, item, 'wait_ended', options?.actor ?? { kind: 'owner' }, {
        reason: options?.waitReason ?? null,
      })
    }
    if (next === 'done' || next === 'canceled') {
      item.closedAt = nowMs()
      item.closeNote = options?.note === undefined ? undefined : clean(options.note, LIMITS.comment)
    } else {
      item.closedAt = undefined
      item.closeNote = undefined
    }
    if (next !== 'needs_you') {
      item.questionEvent = undefined
      item.questionOptions = undefined
    }
    this.persist(botId)
    return { item }
  }

  comment(
    itemUid: string,
    text: string,
    options?: { files?: string[]; actor?: BotItemActor; expectedVersion?: number },
  ): { item: BotItem; event: BotItemEvent } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const body = clean(text, LIMITS.comment)
    if (body.length === 0) throw new RpcFailure('bad-request', 'comment is required', { issues: ['comment'] })
    item.snoozedUntil = undefined
    const event = this.appendEvent(botId, item, 'commented', options?.actor ?? { kind: 'owner' }, {
      text: body,
      ...(options?.files === undefined ? {} : { files: options.files.slice(0, 20) }),
    })
    return { item, event }
  }

  ask(
    itemUid: string,
    question: string,
    options?: { options?: string[]; expectedVersion?: number; actor?: BotItemActor },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const body = clean(question, LIMITS.wait)
    if (body.length === 0) throw new RpcFailure('bad-request', 'question is required', { issues: ['question'] })
    const from = item.status
    assertTransition(from, 'needs_you')
    item.status = 'needs_you'
    item.snoozedUntil = undefined
    const event = this.appendEvent(botId, item, 'status', options?.actor ?? { kind: 'owner' }, {
      from,
      to: 'needs_you',
      question: body,
      ...(options?.options === undefined ? {} : { options: options.options.slice(0, 8) }),
    })
    item.questionEvent = event.id
    item.questionOptions = options?.options === undefined ? [] : options.options.slice(0, 8)
    this.persist(botId)
    return { item }
  }

  answer(
    itemUid: string,
    answer: string,
    options?: { option?: string; expectedVersion?: number },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const body = clean(answer, LIMITS.comment)
    if (body.length === 0) throw new RpcFailure('bad-request', 'answer is required', { issues: ['answer'] })
    const from = item.status
    assertTransition(from, 'working')
    item.snoozedUntil = undefined
    this.appendEvent(botId, item, 'commented', { kind: 'owner' }, {
      text: body,
      ...(options?.option === undefined ? {} : { option: options.option }),
      kind: 'answer',
    })
    item.status = 'working'
    item.questionEvent = undefined
    item.questionOptions = undefined
    this.appendEvent(botId, item, 'status', { kind: 'owner' }, { from, to: 'working' })
    this.persist(botId)
    // 唤醒 bot：回答作为一条用户消息进入产生该 item 的会话。
    this.hooks.wake?.(item.chatId, `[owner answered item #${item.number}] ${body}`)
    try {
      this.hooks.onAnswer?.(item, body)
    } catch (error) {
      console.warn(`[wexora-server] item 回答回调失败（${item.uid}）：`, error)
    }
    return { item }
  }

  assign(
    itemUid: string,
    assignee: { kind: 'bot'; botId: string } | { kind: 'owner' },
    options?: { note?: string; expectedVersion?: number; actor?: BotItemActor },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    if (assignee.kind !== 'owner' && assignee.kind !== 'bot') {
      throw new RpcFailure('bad-request', 'assignee must be owner or bot', { issues: ['assignee'] })
    }
    if (assignee.kind === 'bot' && assignee.botId.trim().length === 0) {
      throw new RpcFailure('bad-request', 'assignee.botId is required', { issues: ['assignee.botId'] })
    }
    const from = item.assignee
    item.assignee = assignee
    item.snoozedUntil = undefined
    this.appendEvent(botId, item, 'reassigned', options?.actor ?? { kind: 'owner' }, {
      from,
      to: assignee,
      ...(options?.note === undefined ? {} : { note: clean(options.note, LIMITS.comment) }),
    })
    // 改派给另一个 bot：向它的 Home Chat 发 handoff，唤醒它。
    if (assignee.kind === 'bot' && assignee.botId !== item.ownerBotId) {
      const chatId = this.hooks.homeChat?.(assignee.botId)
      if (chatId !== undefined) {
        this.hooks.wake?.(chatId, `[handoff] item #${item.number} "${item.title}" 已改派给你。`)
      }
    }
    return { item }
  }

  link(
    itemUid: string,
    kind: BotItemLinkKind,
    ref: string,
    options?: { expectedVersion?: number; actor?: BotItemActor },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const target = clean(ref, 2_000)
    if (target.length === 0) throw new RpcFailure('bad-request', 'ref is required', { issues: ['ref'] })
    if (this.linksFor(itemUid).length >= LIMITS.links) {
      throw new RpcFailure('bad-request', 'too many links', { issues: ['too many links'] })
    }
    item.snoozedUntil = undefined
    this.appendEvent(botId, item, 'linked', options?.actor ?? { kind: 'owner' }, {
      kind: linkKindOf(kind),
      ref: target,
    })
    return { item }
  }

  snooze(
    itemUid: string,
    until?: number,
    options?: { expectedVersion?: number; actor?: BotItemActor },
  ): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    const target = typeof until === 'number' && Number.isFinite(until) && until > 0
      ? Math.floor(until)
      : nowMs() + 24 * 3_600_000
    item.snoozedUntil = target
    this.appendEvent(botId, item, 'snoozed', options?.actor ?? { kind: 'owner' }, { until: target })
    return { item }
  }

  unsnooze(itemUid: string, options?: { expectedVersion?: number; actor?: BotItemActor }): { item: BotItem } {
    const { item, botId } = this.get(itemUid)
    this.assertVersion(item, options?.expectedVersion)
    item.snoozedUntil = undefined
    this.appendEvent(botId, item, 'unsnoozed', options?.actor ?? { kind: 'owner' }, {})
    return { item }
  }

  remove(itemUid: string, options?: { actor?: BotItemActor }): { removed: true } {
    const { item, botId } = this.get(itemUid)
    // B-4：先落 removed 审计事件再删快照，事件流不留「幽灵 item」。
    this.appendEvent(botId, item, 'removed', options?.actor ?? { kind: 'owner' }, { title: item.title })
    this.items.set(
      botId,
      (this.items.get(botId) ?? []).filter((entry) => entry.uid !== itemUid),
    )
    this.index.delete(itemUid)
    this.persist(botId)
    return { removed: true }
  }

  /** Needs you 数量（snooze 到未来的不计）。 */
  needsYouCount(botId: string): number {
    return this.counts(botId).needsYou
  }

  /** 右栏 / 侧栏角标用的分组计数。 */
  counts(botId: string): { needsYou: number; working: number; planned: number; done: number } {
    const now = nowMs()
    const rows = this.items.get(botId) ?? []
    return {
      needsYou: rows.filter(
        (item) => item.status === 'needs_you' && (item.snoozedUntil === undefined || item.snoozedUntil <= now),
      ).length,
      working: rows.filter((item) => item.status === 'working' || item.status === 'waiting').length,
      planned: rows.filter((item) => item.status === 'planned').length,
      done: rows.filter((item) => item.status === 'done').length,
    }
  }

  private assertVersion(item: BotItem, expected: number | undefined): void {
    if (expected === undefined) return
    if (expected !== item.version) {
      throw new RpcFailure('item_changed', `item "${item.uid}" changed`, {
        itemUid: item.uid,
        expectedVersion: expected,
        currentVersion: item.version,
      })
    }
  }
}



