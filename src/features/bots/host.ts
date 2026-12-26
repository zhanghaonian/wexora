/**
 * bot 域的宿主面：身份 / home 文件 / Home Chat / SOUL / MEMORY。
 *
 * 后端方法（`server/src/methods/bots.ts`）：
 *   - `bot.*`：list / get / create / update / remove / duplicate / pause /
 *     resume / homeChat / newChat / chats / soul.* / memory.*。
 *
 * 传输优先复用框架的 `connection.rpc.call('/api', …)`，没有 connection 时
 * 退回 `fetch(location.origin + '/api/<method>')`（浏览器 dev 模式）。
 */

export type BotPermissionMode = 'default' | 'read-only' | 'workspace-write' | 'danger-full-access'
export type BotChatKind = 'home' | 'chat' | 'thread' | 'automation' | 'worker' | 'room'

export interface BotAvatar {
  kind: 'initials' | 'emoji' | 'image'
  text?: string
  dataUrl?: string
  color?: string
}

export interface BotMember {
  id: string
  name: string
  source: string
  workspaceId?: string
  avatarUrl?: string
  kind?: 'app' | 'role' | 'group'
}

export interface BotRecord {
  id: string
  name: string
  folder: string
  purpose: string
  avatar: BotAvatar
  agentPreset?: string
  model?: { provider: string; model: string; reasoningEffort?: string }
  permissionMode: BotPermissionMode
  workspaceId?: string
  host: { kind: 'local'; name: string }
  folderId?: string
  members: BotMember[]
  connectors: Array<{ id: string; service: string }>
  paused: boolean
  firstRun: boolean
  chatSessionId?: string
  templateId?: string
  createdAt: number
  updatedAt: number
}

export interface BotFolder {
  id: string
  name: string
  icon?: string
  order: number
}

export interface BotChat {
  sessionId: string
  title: string
  updatedAt: number
  botChatKind?: BotChatKind
}

export interface BotMemoryView {
  text: string
  topics: string[]
}

export interface BotMemoryVersion {
  id: string
  createdAt: number
  text: string
}

// ---------------------------------------------------------------- P1 items

export type BotItemStatus = 'planned' | 'working' | 'waiting' | 'needs_you' | 'done' | 'canceled'
export type BotItemLinkKind = 'dispatch' | 'pr' | 'url' | 'file' | 'automation'

export interface BotItem {
  uid: string
  number: number
  ownerBotId: string
  chatId: string
  source: { kind: string; title: string | null }
  madeBy: { botId: string; chatId: string } | null
  title: string
  description?: string
  doneMeans?: string
  status: BotItemStatus
  assignee: { kind: 'bot'; botId: string } | { kind: 'owner' }
  questionEvent?: number
  questionOptions?: string[]
  waitEvent?: number
  closeNote?: string
  snoozedUntil?: number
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
  kind: string
  actor: { kind: string; botId?: string; chatId?: string; why?: string }
  data: Record<string, unknown>
  createdAt: number
}

export interface BotItemLink {
  itemUid: string
  kind: BotItemLinkKind
  ref: string
  addedEvent: number
}

export interface BotItemCounts {
  needsYou: number
  working: number
  planned: number
  done: number
}

// ---------------------------------------------------------------- P2 automations

export type BotAutomationKind = 'schedule' | 'event' | 'webhook'

export interface BotAutomationSchedule {
  kind: 'interval' | 'daily' | 'weekdays' | 'weekly' | 'cron' | 'rrule'
  expr: string
  timeZone?: string
}

export interface BotAutomation {
  id: string
  botId: string
  name: string
  kind: BotAutomationKind
  schedule?: BotAutomationSchedule
  event?: { source: string; filter: Record<string, unknown> }
  webhook?: { token?: string; signingSecretRef?: string }
  prompt: string
  chatId?: string
  reportTo?: { kind: 'chat' | 'connector'; id?: string }
  lookAround?: boolean
  memoryUpkeep?: boolean
  enabled: boolean
  lastRunAt?: number
  nextRunAt?: number
  error?: string
  createdAt: number
  updatedAt: number
}

export interface BotAutomationRun {
  id: string
  automationId: string
  botId: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  startedAt: number
  finishedAt?: number
  sessionId?: string
  result?: string
  error?: string
}

// ---------------------------------------------------------------- P2 connectors

export type BotConnectorKind =
  | 'webhook' | 'feishu' | 'lark' | 'telegram'
  | 'slack' | 'discord' | 'github' | 'linear' | 'google'

export interface BotConnector {
  id: string
  botId: string
  service: BotConnectorKind
  name: string
  config: Record<string, unknown>
  credentialRef?: string
  enabled: boolean
  status: 'connected' | 'error' | 'disconnected'
  howToAsk?: string
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------- P3 workers

export type BotWorkerStatus = 'running' | 'done' | 'error' | 'stopped' | 'interrupted'

export interface BotWorker {
  id: string
  botId: string
  itemUid?: string
  title?: string
  sessionId: string
  worktree?: string
  branch?: string
  isolated: boolean
  status: BotWorkerStatus
  startedAt: number
  finishedAt?: number
  report?: string
  error?: string
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------- P3 rooms

export interface BotRoom {
  id: string
  name: string
  hostBotId: string
  memberBotIds: string[]
  createdAt: number
}

export interface BotRoomMessage {
  id: string
  roomId: string
  author: 'owner' | 'bot'
  botId?: string
  text: string
  createdAt: number
}

// ---------------------------------------------------------------- P3 import

export interface BotImportPlan {
  source: string
  name: string
  soul: string
  memory: string
  skills: Array<{ name: string; description: string; instruction: string }>
  automations: Array<{
    name: string
    kind: 'schedule' | 'event' | 'webhook'
    schedule?: { kind: string; expr: string }
    prompt: string
  }>
  connectors: Array<{ service: string; name: string; config: Record<string, unknown> }>
  skipped: Array<{ path: string; reason: string }>
}

export interface BotTemplate {  id: string
  category: 'coding' | 'releases' | 'support' | 'planning' | 'ops' | 'personal'
  name: string
  line: string
  firstChat: string
  soul: string
  skills: string[]
  connectors: Array<{ service: string; note: string }>
  schedules: Array<{ when: string; rrule: string; prompt: string }>
  events: Array<{ name: string; source: string; event: string; prompt: string }>
  example: [string, string]
}

export interface BotSearchResult {
  bots: Array<{ id: string; name: string; purpose: string; folder: string }>
  items: Array<{ uid: string; botId: string; number: number; title: string; status: string }>
  chats: Array<{ sessionId: string; botId: string; title: string }>
}

export interface BotUsage {
  sessions: number
  calls: number
  inputTokens: number
  outputTokens: number
  cost: number
  byModel: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; cost: number; calls: number }>
}

export interface BotAuditEntry {
  time: number
  type: string
  actor?: string
  target?: string
  outcome?: string
  data?: Record<string, unknown>
}

export interface BotCreateInput {
  name: string
  purpose?: string
  avatar?: BotAvatar
  agentPreset?: string
  permissionMode?: BotPermissionMode
  workspaceId?: string
  templateId?: string
}

export interface BotUpdatePatch {
  name?: string
  purpose?: string
  avatar?: BotAvatar
  agentPreset?: string
  permissionMode?: BotPermissionMode
  workspaceId?: string
  paused?: boolean
}

/** 一次 RPC 调用：`method` 是 `bot.*` 的 wire 名。 */
export type BotCall = (method: string, payload?: unknown) => Promise<unknown>

let rpcSeq = 0

async function rawCall(apiBase: string, method: string, payload: unknown): Promise<unknown> {
  const rpcId = `wexora-bots-${Date.now()}-${++rpcSeq}`
  const base = apiBase.replace(/\/+$/, '')
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const full = (await response.json()) as {
    rpcId?: string
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
  }
  if (full.rpcId !== rpcId) throw new Error('rpcId mismatch')
  const result = full.result
  if (result === undefined || result.ok !== true) {
    throw new Error(result?.error?.message ?? result?.error?.code ?? '请求失败')
  }
  return result.value
}

/** 从 connection 服务抽出 RPC caller；不可用时返回 null。 */
export function botsCallFromConnection(connection: unknown): BotCall | null {
  const rpc = (connection as { rpc?: { call?: unknown } } | undefined)?.rpc
  if (rpc === undefined || typeof rpc.call !== 'function') return null
  const call = rpc.call.bind(rpc) as (
    channel: string,
    endpoint: string,
    payload: unknown,
  ) => Promise<{ ok?: boolean; value?: unknown; error?: { message?: string } }>
  return async (method, payload) => {
    const result = await call('/api', method, payload)
    if (result?.ok !== true) throw new Error(result?.error?.message ?? `${method} 调用失败`)
    return result.value
  }
}

/** 从 connection 服务或 location.origin 构造 caller。 */
export function botsCallFromConnectionOrOrigin(connection: unknown): BotCall | null {
  const fromConnection = botsCallFromConnection(connection)
  if (fromConnection !== null) return fromConnection
  const base = (connection as { api?: { resolveBase?: () => string } } | undefined)?.api
  const resolved = base?.resolveBase?.()
  const origin = resolved ?? (typeof location === 'undefined' ? '' : location.origin)
  if (origin.length === 0) return null
  return (method, payload) => rawCall(`${origin}/api`, method, payload)
}

/** 页面 / 侧栏用到的全部宿主操作。 */
export interface BotsHost {
  list(): Promise<{ bots: BotRecord[]; folders: BotFolder[] }>
  get(botId: string): Promise<BotRecord>
  create(input: BotCreateInput): Promise<{ bot: BotRecord; homeChatSessionId: string }>
  update(botId: string, patch: BotUpdatePatch): Promise<BotRecord>
  remove(botId: string, deleteHome?: boolean): Promise<void>
  duplicate(botId: string, name?: string): Promise<{ bot: BotRecord; homeChatSessionId: string }>
  pause(botId: string): Promise<BotRecord>
  resume(botId: string): Promise<BotRecord>
  homeChat(botId: string): Promise<string>
  newChat(botId: string, title?: string): Promise<string>
  chats(botId: string): Promise<BotChat[]>
  readSoul(botId: string): Promise<string>
  updateSoul(botId: string, text: string): Promise<void>
  readMemory(botId: string): Promise<BotMemoryView>
  updateMemory(botId: string, text: string): Promise<void>
  forgetMemory(botId: string, fact: string): Promise<number>
  upkeepMemory(botId: string, text: string): Promise<{ ok: boolean; diff: string }>
  memoryHistory(botId: string): Promise<BotMemoryVersion[]>
  undoMemory(botId: string): Promise<{ ok: boolean; restored?: string }>
  // P1 items
  listItems(botId: string, status?: BotItemStatus): Promise<{ items: BotItem[]; hasMore: boolean; needsYou: number }>
  getItem(itemUid: string): Promise<{ item: BotItem; events: BotItemEvent[]; links: BotItemLink[] }>
  createItem(input: { botId: string; chatId: string; title: string; description?: string; doneMeans?: string }): Promise<BotItem>
  updateItem(itemUid: string, patch: { title?: string; description?: string; doneMeans?: string }): Promise<BotItem>
  setItemStatus(itemUid: string, status: BotItemStatus, note?: string): Promise<BotItem>
  commentItem(itemUid: string, text: string): Promise<BotItem>
  askItem(itemUid: string, question: string, options?: string[]): Promise<BotItem>
  answerItem(itemUid: string, answer: string, option?: string): Promise<BotItem>
  assignItem(itemUid: string, assignee: { kind: 'owner' } | { kind: 'bot'; botId: string }): Promise<BotItem>
  linkItem(itemUid: string, kind: BotItemLinkKind, ref: string): Promise<BotItem>
  snoozeItem(itemUid: string, until?: number): Promise<BotItem>
  unsnoozeItem(itemUid: string): Promise<BotItem>
  removeItem(itemUid: string): Promise<void>
  itemCounts(botId: string): Promise<BotItemCounts>
  // P2 automations
  listAutomations(botId: string): Promise<BotAutomation[]>
  createAutomation(input: {
    botId: string
    name: string
    kind: BotAutomationKind
    schedule?: BotAutomationSchedule
    event?: { source: string; filter: Record<string, unknown> }
    webhook?: { token?: string; signingSecretRef?: string }
    prompt: string
    enabled?: boolean
    lookAround?: boolean
    memoryUpkeep?: boolean
    chatId?: string
    reportTo?: { kind: 'chat' | 'connector'; id?: string }
  }): Promise<BotAutomation>
  updateAutomation(automationId: string, patch: Partial<Pick<BotAutomation, 'name' | 'prompt' | 'enabled' | 'schedule' | 'lookAround' | 'memoryUpkeep' | 'chatId' | 'reportTo'>>): Promise<BotAutomation>
  pauseAutomation(automationId: string): Promise<BotAutomation>
  resumeAutomation(automationId: string): Promise<BotAutomation>
  removeAutomation(automationId: string): Promise<void>
  runAutomation(automationId: string): Promise<BotAutomationRun>
  automationHistory(automationId: string): Promise<BotAutomationRun[]>
  // P2 connectors
  listConnectors(botId: string): Promise<BotConnector[]>
  addConnector(input: {
    botId: string
    service: BotConnectorKind
    name: string
    config: Record<string, unknown>
    credential?: string
  }): Promise<BotConnector>
  updateConnector(connectorId: string, patch: { name?: string; config?: Record<string, unknown>; enabled?: boolean; credential?: string }): Promise<BotConnector>
  removeConnector(connectorId: string): Promise<void>
  testConnector(connectorId: string): Promise<{ ok: boolean; detail: string }>
  connectorPath(connectorId: string): Promise<string>
  // P2 members
  listMembers(botId: string): Promise<BotMember[]>
  addMember(botId: string, member: BotMember): Promise<BotMember[]>
  removeMember(botId: string, memberId: string, source: string): Promise<BotMember[]>
  // P3 workers
  listWorkers(botId: string): Promise<BotWorker[]>
  startWorker(input: { botId: string; itemUid?: string; prompt: string; worktree?: boolean; title?: string }): Promise<BotWorker>
  stopWorker(workerId: string): Promise<BotWorker>
  resumeWorker(workerId: string, prompt?: string): Promise<BotWorker>
  // P3 rooms
  listRooms(): Promise<BotRoom[]>
  createRoom(input: { name: string; hostBotId: string; memberBotIds: string[] }): Promise<BotRoom>
  removeRoom(roomId: string): Promise<void>
  postRoom(roomId: string, text: string, botId?: string): Promise<BotRoomMessage[]>
  roomMessages(roomId: string): Promise<BotRoomMessage[]>
  // P3 import
  planImport(path: string): Promise<BotImportPlan>
  applyImport(path: string, name?: string): Promise<{ bot: BotRecord; imported: { skills: number; automations: number; connectors: number } }>
  // P4 folders
  listFolders(): Promise<BotFolder[]>
  createFolder(name: string, icon?: string): Promise<BotFolder>
  updateFolder(folderId: string, patch: { name?: string; icon?: string; order?: number }): Promise<BotFolder>
  removeFolder(folderId: string): Promise<void>
  moveBotToFolder(botId: string, folderId?: string): Promise<BotRecord>
  reorderFolders(folderIds: string[]): Promise<BotFolder[]>
  // P4 templates
  listTemplates(): Promise<BotTemplate[]>
  getTemplate(id: string): Promise<BotTemplate>
  search(query: string): Promise<BotSearchResult>
  usage(botId: string): Promise<BotUsage>
  audit(botId?: string): Promise<BotAuditEntry[]>
}

/** 组装宿主面。`call` 为 null 时所有操作都会抛「后端未就绪」。 */
export function buildBotsHost(call: BotCall | null): BotsHost {
  const guard = (): BotCall => {
    if (call === null) throw new Error('backend-unavailable')
    return call
  }
  return {
    async list() {
      const value = (await guard()('bot.list', {})) as { bots?: BotRecord[]; folders?: BotFolder[] } | undefined
      return { bots: value?.bots ?? [], folders: value?.folders ?? [] }
    },
    async get(botId) {
      const value = (await guard()('bot.get', { botId })) as { bot?: BotRecord } | undefined
      if (value?.bot === undefined) throw new Error('bot.get 未返回记录')
      return value.bot
    },
    async create(input) {
      const value = (await guard()('bot.create', input)) as
        | { bot?: BotRecord; homeChatSessionId?: string }
        | undefined
      if (value?.bot === undefined || value.homeChatSessionId === undefined) {
        throw new Error('bot.create 未返回记录')
      }
      return { bot: value.bot, homeChatSessionId: value.homeChatSessionId }
    },
    async update(botId, patch) {
      const value = (await guard()('bot.update', { botId, patch })) as { bot?: BotRecord } | undefined
      if (value?.bot === undefined) throw new Error('bot.update 未返回记录')
      return value.bot
    },
    async remove(botId, deleteHome) {
      await guard()('bot.remove', { botId, ...(deleteHome === undefined ? {} : { deleteHome }) })
    },
    async duplicate(botId, name) {
      const value = (await guard()('bot.duplicate', { botId, ...(name === undefined ? {} : { name }) })) as
        | { bot?: BotRecord; homeChatSessionId?: string }
        | undefined
      if (value?.bot === undefined || value.homeChatSessionId === undefined) {
        throw new Error('bot.duplicate 未返回记录')
      }
      return { bot: value.bot, homeChatSessionId: value.homeChatSessionId }
    },
    async pause(botId) {
      const value = (await guard()('bot.pause', { botId })) as { bot?: BotRecord } | undefined
      if (value?.bot === undefined) throw new Error('bot.pause 未返回记录')
      return value.bot
    },
    async resume(botId) {
      const value = (await guard()('bot.resume', { botId })) as { bot?: BotRecord } | undefined
      if (value?.bot === undefined) throw new Error('bot.resume 未返回记录')
      return value.bot
    },
    async homeChat(botId) {
      const value = (await guard()('bot.homeChat', { botId })) as { sessionId?: string } | undefined
      if (value?.sessionId === undefined) throw new Error('bot.homeChat 未返回 sessionId')
      return value.sessionId
    },
    async newChat(botId, title) {
      const value = (await guard()('bot.newChat', { botId, ...(title === undefined ? {} : { title }) })) as
        | { sessionId?: string }
        | undefined
      if (value?.sessionId === undefined) throw new Error('bot.newChat 未返回 sessionId')
      return value.sessionId
    },
    async chats(botId) {
      const value = (await guard()('bot.chats', { botId })) as { chats?: BotChat[] } | undefined
      return value?.chats ?? []
    },
    async readSoul(botId) {
      const value = (await guard()('bot.soul.read', { botId })) as { text?: string } | undefined
      return value?.text ?? ''
    },
    async updateSoul(botId, text) {
      await guard()('bot.soul.update', { botId, text })
    },
    async readMemory(botId) {
      const value = (await guard()('bot.memory.read', { botId })) as
        | { text?: string; topics?: string[] }
        | undefined
      return { text: value?.text ?? '', topics: value?.topics ?? [] }
    },
    async updateMemory(botId, text) {
      await guard()('bot.memory.update', { botId, text })
    },
    async forgetMemory(botId, fact) {
      const value = (await guard()('bot.memory.forget', { botId, fact })) as { removed?: number } | undefined
      return value?.removed ?? 0
    },
    async upkeepMemory(botId, text) {
      return (await guard()('bot.memory.upkeep', { botId, text })) as { ok: boolean; diff: string }
    },
    async memoryHistory(botId) {
      const value = (await guard()('bot.memory.history', { botId })) as { versions?: BotMemoryVersion[] } | undefined
      return value?.versions ?? []
    },
    async undoMemory(botId) {
      return (await guard()('bot.memory.undo', { botId })) as { ok: boolean; restored?: string }
    },
    // ------------------------------------------------------------- P1 items
    async listItems(botId, status) {
      const value = (await guard()('bot.item.list', {
        botId,
        ...(status === undefined ? {} : { status }),
      })) as { items?: BotItem[]; hasMore?: boolean; needsYou?: number } | undefined
      return { items: value?.items ?? [], hasMore: value?.hasMore === true, needsYou: value?.needsYou ?? 0 }
    },
    async getItem(itemUid) {
      const value = (await guard()('bot.item.get', { itemUid })) as
        | { item?: BotItem; events?: BotItemEvent[]; links?: BotItemLink[] }
        | undefined
      if (value?.item === undefined) throw new Error('bot.item.get 未返回工作项')
      return { item: value.item, events: value.events ?? [], links: value.links ?? [] }
    },
    async createItem(input) {
      const value = (await guard()('bot.item.create', input)) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.create 未返回工作项')
      return value.item
    },
    async updateItem(itemUid, patch) {
      const value = (await guard()('bot.item.update', { itemUid, patch })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.update 未返回工作项')
      return value.item
    },
    async setItemStatus(itemUid, status, note) {
      const value = (await guard()('bot.item.status', {
        itemUid,
        status,
        ...(note === undefined ? {} : { note }),
      })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.status 未返回工作项')
      return value.item
    },
    async commentItem(itemUid, text) {
      const value = (await guard()('bot.item.comment', { itemUid, text })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.comment 未返回工作项')
      return value.item
    },
    async askItem(itemUid, question, options) {
      const value = (await guard()('bot.item.ask', {
        itemUid,
        question,
        ...(options === undefined ? {} : { options }),
      })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.ask 未返回工作项')
      return value.item
    },
    async answerItem(itemUid, answer, option) {
      const value = (await guard()('bot.item.answer', {
        itemUid,
        answer,
        ...(option === undefined ? {} : { option }),
      })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.answer 未返回工作项')
      return value.item
    },
    async assignItem(itemUid, assignee) {
      const value = (await guard()('bot.item.assign', { itemUid, assignee })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.assign 未返回工作项')
      return value.item
    },
    async linkItem(itemUid, kind, ref) {
      const value = (await guard()('bot.item.link', { itemUid, kind, ref })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.link 未返回工作项')
      return value.item
    },
    async snoozeItem(itemUid, until) {
      const value = (await guard()('bot.item.snooze', {
        itemUid,
        ...(until === undefined ? {} : { until }),
      })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.snooze 未返回工作项')
      return value.item
    },
    async unsnoozeItem(itemUid) {
      const value = (await guard()('bot.item.unsnooze', { itemUid })) as { item?: BotItem } | undefined
      if (value?.item === undefined) throw new Error('bot.item.unsnooze 未返回工作项')
      return value.item
    },
    async removeItem(itemUid) {
      await guard()('bot.item.remove', { itemUid })
    },
    async itemCounts(botId) {
      const value = (await guard()('bot.item.counts', { botId })) as BotItemCounts | undefined
      return value ?? { needsYou: 0, working: 0, planned: 0, done: 0 }
    },
    // ------------------------------------------------------------- P2 automations
    async listAutomations(botId) {
      const value = (await guard()('bot.automation.list', { botId })) as { automations?: BotAutomation[] } | undefined
      return value?.automations ?? []
    },
    async createAutomation(input) {
      const value = (await guard()('bot.automation.create', input)) as { automation?: BotAutomation } | undefined
      if (value?.automation === undefined) throw new Error('bot.automation.create 未返回自动化')
      return value.automation
    },
    async updateAutomation(automationId, patch) {
      const value = (await guard()('bot.automation.update', { automationId, patch })) as { automation?: BotAutomation } | undefined
      if (value?.automation === undefined) throw new Error('bot.automation.update 未返回自动化')
      return value.automation
    },
    async pauseAutomation(automationId) {
      const value = (await guard()('bot.automation.pause', { automationId })) as { automation?: BotAutomation } | undefined
      if (value?.automation === undefined) throw new Error('bot.automation.pause 未返回自动化')
      return value.automation
    },
    async resumeAutomation(automationId) {
      const value = (await guard()('bot.automation.resume', { automationId })) as { automation?: BotAutomation } | undefined
      if (value?.automation === undefined) throw new Error('bot.automation.resume 未返回自动化')
      return value.automation
    },
    async removeAutomation(automationId) {
      await guard()('bot.automation.remove', { automationId })
    },
    async runAutomation(automationId) {
      const value = (await guard()('bot.automation.runNow', { automationId })) as { run?: BotAutomationRun } | undefined
      if (value?.run === undefined) throw new Error('bot.automation.runNow 未返回 run')
      return value.run
    },
    async automationHistory(automationId) {
      const value = (await guard()('bot.automation.history', { automationId })) as { runs?: BotAutomationRun[] } | undefined
      return value?.runs ?? []
    },
    // ------------------------------------------------------------- P2 connectors
    async listConnectors(botId) {
      const value = (await guard()('bot.connector.list', { botId })) as { connectors?: BotConnector[] } | undefined
      return value?.connectors ?? []
    },
    async addConnector(input) {
      const value = (await guard()('bot.connector.add', input)) as { connector?: BotConnector } | undefined
      if (value?.connector === undefined) throw new Error('bot.connector.add 未返回连接器')
      return value.connector
    },
    async updateConnector(connectorId, patch) {
      const value = (await guard()('bot.connector.update', { connectorId, patch })) as { connector?: BotConnector } | undefined
      if (value?.connector === undefined) throw new Error('bot.connector.update 未返回连接器')
      return value.connector
    },
    async removeConnector(connectorId) {
      await guard()('bot.connector.remove', { connectorId })
    },
    async testConnector(connectorId) {
      return (await guard()('bot.connector.test', { connectorId })) as { ok: boolean; detail: string }
    },
    async connectorPath(connectorId) {
      const value = (await guard()('bot.connector.path', { connectorId })) as { path?: string } | undefined
      return value?.path ?? ''
    },
    // ------------------------------------------------------------- P2 members
    async listMembers(botId) {
      const value = (await guard()('bot.member.list', { botId })) as { members?: BotMember[] } | undefined
      return value?.members ?? []
    },
    async addMember(botId, member) {
      const value = (await guard()('bot.member.add', { botId, member })) as { members?: BotMember[] } | undefined
      return value?.members ?? []
    },
    async removeMember(botId, memberId, source) {
      const value = (await guard()('bot.member.remove', { botId, memberId, source })) as { members?: BotMember[] } | undefined
      return value?.members ?? []
    },
    // ------------------------------------------------------------- P3 workers
    async listWorkers(botId) {
      const value = (await guard()('bot.worker.list', { botId })) as { workers?: BotWorker[] } | undefined
      return value?.workers ?? []
    },
    async startWorker(input) {
      const value = (await guard()('bot.worker.start', input)) as { worker?: BotWorker } | undefined
      if (value?.worker === undefined) throw new Error('bot.worker.start 未返回 worker')
      return value.worker
    },
    async stopWorker(workerId) {
      const value = (await guard()('bot.worker.stop', { workerId })) as { worker?: BotWorker } | undefined
      if (value?.worker === undefined) throw new Error('bot.worker.stop 未返回 worker')
      return value.worker
    },
    async resumeWorker(workerId, prompt) {
      const value = (await guard()('bot.worker.resume', {
        workerId,
        ...(prompt === undefined ? {} : { prompt }),
      })) as { worker?: BotWorker } | undefined
      if (value?.worker === undefined) throw new Error('bot.worker.resume 未返回 worker')
      return value.worker
    },
    // ------------------------------------------------------------- P3 rooms
    async listRooms() {
      const value = (await guard()('bot.room.list', {})) as { rooms?: BotRoom[] } | undefined
      return value?.rooms ?? []
    },
    async createRoom(input) {
      const value = (await guard()('bot.room.create', input)) as { room?: BotRoom } | undefined
      if (value?.room === undefined) throw new Error('bot.room.create 未返回房间')
      return value.room
    },
    async removeRoom(roomId) {
      await guard()('bot.room.remove', { roomId })
    },
    async postRoom(roomId, text, botId) {
      const value = (await guard()('bot.room.post', {
        roomId,
        text,
        ...(botId === undefined ? {} : { botId }),
      })) as { messages?: BotRoomMessage[] } | undefined
      return value?.messages ?? []
    },
    async roomMessages(roomId) {
      const value = (await guard()('bot.room.messages', { roomId })) as { messages?: BotRoomMessage[] } | undefined
      return value?.messages ?? []
    },
    // ------------------------------------------------------------- P3 import
    async planImport(path) {
      return (await guard()('bot.import.plan', { path })) as BotImportPlan
    },
    async applyImport(path, name) {
      return (await guard()('bot.import.apply', {
        path,
        ...(name === undefined ? {} : { name }),
      })) as { bot: BotRecord; imported: { skills: number; automations: number; connectors: number } }
    },
    // ------------------------------------------------------------- P4 folders
    async listFolders() {
      const value = (await guard()('bot.folder.list', {})) as { folders?: BotFolder[] } | undefined
      return value?.folders ?? []
    },
    async createFolder(name, icon) {
      const value = (await guard()('bot.folder.create', {
        name,
        ...(icon === undefined ? {} : { icon }),
      })) as { folder?: BotFolder } | undefined
      if (value?.folder === undefined) throw new Error('bot.folder.create 未返回文件夹')
      return value.folder
    },
    async updateFolder(folderId, patch) {
      const value = (await guard()('bot.folder.update', { folderId, patch })) as { folder?: BotFolder } | undefined
      if (value?.folder === undefined) throw new Error('bot.folder.update 未返回文件夹')
      return value.folder
    },
    async removeFolder(folderId) {
      await guard()('bot.folder.remove', { folderId })
    },
    async moveBotToFolder(botId, folderId) {
      const value = (await guard()('bot.folder.move', {
        botId,
        ...(folderId === undefined ? {} : { folderId }),
      })) as { bot?: BotRecord } | undefined
      if (value?.bot === undefined) throw new Error('bot.folder.move 未返回 bot')
      return value.bot
    },
    async reorderFolders(folderIds) {
      const value = (await guard()('bot.folder.reorder', { folderIds })) as { folders?: BotFolder[] } | undefined
      return value?.folders ?? []
    },
    // ------------------------------------------------------------- P4 templates
    async listTemplates() {
      const value = (await guard()('bot.template.list', {})) as { templates?: BotTemplate[] } | undefined
      return value?.templates ?? []
    },
    async getTemplate(id) {
      const value = (await guard()('bot.template.get', { id })) as { template?: BotTemplate } | undefined
      if (value?.template === undefined) throw new Error('bot.template.get 未返回模板')
      return value.template
    },
    async search(query) {
      return (await guard()('bot.search', { query })) as BotSearchResult
    },
    async usage(botId) {
      return (await guard()('bot.usage', { botId })) as BotUsage
    },
    async audit(botId) {
      const value = (await guard()('bot.audit', {
        ...(botId === undefined ? {} : { botId }),
      })) as { entries?: BotAuditEntry[] } | undefined
      return value?.entries ?? []
    },
  }
}

