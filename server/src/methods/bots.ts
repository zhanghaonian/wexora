/**
 * bot 域的 RPC 方法装配（P0）：`registerBotMethods({ bots })`。
 *
 * 形状约定（与 `server/src/services/bots.ts` 同源）：
 *   bot.list            → { bots, folders }
 *   bot.get             → { bot }
 *   bot.create          → { bot, homeChatSessionId }
 *   bot.update          → { bot }
 *   bot.remove          → { removed: true }
 *   bot.duplicate       → { bot, homeChatSessionId }
 *   bot.pause/resume    → { bot }
 *   bot.homeChat        → { sessionId }
 *   bot.newChat         → { sessionId }
 *   bot.chats           → { chats }
 *   bot.soul.read       → { text }
 *   bot.soul.update     → { ok: true }
 *   bot.memory.read     → { text, topics }
 *   bot.memory.update   → { ok: true }
 *   bot.memory.forget   → { removed: number }
 *
 * 服务层抛 `bot-not-found` / `bot_folder_not_owned` 时，RPC 层翻译成
 * `bad-request` + `details.issues`（与 goals / memory 同惯例），线上不出现
 * 集合外的 code。
 */
import type { BotAvatar, BotPermissionMode, BotService } from '../services/bots.js'
import type { BotAutomationService } from '../services/botAutomations.js'
import type { BotItemService } from '../services/botItems.js'
import type { BotConnectorService } from '../services/botConnectors.js'
import type { BotWorkerService } from '../services/botWorkers.js'
import type { BotRoomService } from '../services/botRooms.js'
import type { SessionService } from '../services/sessions.js'
import { listUsage } from '../services/usage.js'
import { auditLog } from '../services/audit.js'
import type { SkillService } from '../services/skills.js'
import { BOT_TEMPLATES, findBotTemplate } from '../services/botTemplates.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function avatarOf(value: unknown): BotAvatar | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const kind = record.kind
  if (kind !== 'initials' && kind !== 'emoji' && kind !== 'image') return undefined
  return {
    kind,
    ...(typeof record.text === 'string' ? { text: record.text } : {}),
    ...(typeof record.dataUrl === 'string' ? { dataUrl: record.dataUrl } : {}),
    ...(typeof record.color === 'string' ? { color: record.color } : {}),
  }
}

function modelOf(value: unknown): { provider: string; model: string; reasoningEffort?: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
  if (record.provider.length === 0 || record.model.length === 0) return undefined
  return {
    provider: record.provider,
    model: record.model,
    ...(typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {}),
  }
}

function permissionOf(value: unknown): BotPermissionMode | undefined {
  if (
    value === 'default' ||
    value === 'read-only' ||
    value === 'workspace-write' ||
    value === 'danger-full-access'
  ) {
    return value
  }
  return undefined
}

/** 只透传允许的字段，避免 RPC 调用方塞任意属性进记录。 */
function patchOf(payload: unknown): Parameters<BotService['update']>[1] {
  const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  const patch: Parameters<BotService['update']>[1] = {}
  if (typeof record.name === 'string') patch.name = record.name
  if (typeof record.purpose === 'string') patch.purpose = record.purpose
  if (record.avatar !== undefined) {
    const avatar = avatarOf(record.avatar)
    if (avatar !== undefined) patch.avatar = avatar
  }
  if (typeof record.agentPreset === 'string') patch.agentPreset = record.agentPreset
  if (record.model !== undefined) {
    const model = modelOf(record.model)
    if (model !== undefined) patch.model = model
  }
  if (record.permissionMode !== undefined) {
    const mode = permissionOf(record.permissionMode)
    if (mode !== undefined) patch.permissionMode = mode
  }
  if (typeof record.workspaceId === 'string') patch.workspaceId = record.workspaceId
  if (typeof record.folderId === 'string') patch.folderId = record.folderId
  if (typeof record.paused === 'boolean') patch.paused = record.paused
  return patch
}

export function registerBotMethods(deps: {
  bots: BotService
  botItems?: BotItemService
  sessions?: SessionService
  automations?: BotAutomationService
  connectors?: BotConnectorService
  workers?: BotWorkerService
  rooms?: BotRoomService
  skills?: SkillService
  reload?: () => Promise<void> | void
}): void {
  const { bots, botItems, sessions, automations, connectors, workers, rooms, skills, reload } = deps
  registerMethods({
    'bot.list': async () => bots.list(),
    'bot.get': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      return { bot: bots.get(botId) }
    },
    'bot.create': async (payload) => {
      const name = str(payload?.name)
      if (name.trim().length === 0) throw new RpcFailure('bad-request', 'name is required', { issues: ['name is required'] })
      const created = bots.create({
        name,
        ...(typeof payload?.purpose === 'string' ? { purpose: payload.purpose } : {}),
        ...(payload?.avatar !== undefined ? { avatar: avatarOf(payload.avatar) } : {}),
        ...(typeof payload?.templateId === 'string' ? { templateId: payload.templateId } : {}),
        ...(typeof payload?.agentPreset === 'string' ? { agentPreset: payload.agentPreset } : {}),
        ...(payload?.model !== undefined ? { model: modelOf(payload.model) } : {}),
        ...(payload?.permissionMode !== undefined ? { permissionMode: permissionOf(payload.permissionMode) } : {}),
        ...(typeof payload?.workspaceId === 'string' ? { workspaceId: payload.workspaceId } : {}),
        ...(typeof payload?.folderId === 'string' ? { folderId: payload.folderId } : {}),
      })
      const template = typeof payload?.templateId === 'string' ? findBotTemplate(payload.templateId) : undefined
      if (template !== undefined) {
        try {
          bots.updateSoul(created.bot.id, template.soul)
        } catch {
          /* SOUL 写入失败不阻断创建 */
        }
        if (skills !== undefined) {
          for (const skill of template.skills) {
            try {
              skills.create({ name: skill, description: template.name, instruction: template.soul })
            } catch {
              /* 技能重名 / 失败不阻断创建 */
            }
          }
        }
        if (automations !== undefined) {
          for (const schedule of template.schedules) {
            try {
              automations.create({
                botId: created.bot.id,
                name: `${template.name} · ${schedule.when}`,
                kind: 'schedule',
                schedule: { kind: 'cron', expr: schedule.rrule },
                prompt: schedule.prompt,
                enabled: false,
              })
            } catch {
              /* 单个自动化失败不阻断创建 */
            }
          }
          for (const event of template.events) {
            try {
              automations.create({
                botId: created.bot.id,
                name: `${template.name} · ${event.name}`,
                kind: 'event',
                event: { source: event.source as never, filter: { event: event.event } },
                prompt: event.prompt,
                enabled: false,
              })
            } catch {
              /* 单个事件自动化失败不阻断创建 */
            }
          }
        }
      }
      return created
    },
    'bot.update': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      return bots.update(botId, patchOf(payload?.patch ?? payload))
    },
    'bot.remove': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      // 删除 bot 时一并停掉它的自动化 / 连接器 / worker，并从群聊里移除。
      for (const automation of automations?.list(botId).automations ?? []) {
        try {
          automations?.remove(automation.id)
        } catch {
          /* 单个失败不阻断删除 */
        }
      }
      for (const connector of connectors?.list(botId).connectors ?? []) {
        try {
          await connectors?.remove(connector.id)
        } catch {
          /* 单个失败不阻断删除 */
        }
      }
      for (const worker of workers?.list(botId).workers ?? []) {
        try {
          workers?.stop(worker.id)
        } catch {
          /* 单个失败不阻断删除 */
        }
      }
      for (const room of rooms?.list().rooms ?? []) {
        try {
          if (room.hostBotId === botId) {
            rooms?.remove(room.id)
          } else if (room.memberBotIds.includes(botId)) {
            rooms?.removeMember(room.id, botId)
          }
        } catch {
          /* 单个失败不阻断删除 */
        }
      }
      return bots.remove(botId, payload?.deleteHome === true)
    },
    'bot.duplicate': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      return bots.duplicate(botId, typeof payload?.name === 'string' ? payload.name : undefined)
    },
    'bot.pause': async (payload) => ({ bot: bots.pause(str(payload?.botId)).bot }),
    'bot.resume': async (payload) => ({ bot: bots.resume(str(payload?.botId)).bot }),
    'bot.homeChat': async (payload) => bots.homeChat(str(payload?.botId)),
    'bot.newChat': async (payload) =>
      bots.newChat(str(payload?.botId), typeof payload?.title === 'string' ? payload.title : undefined),
    'bot.chats': async (payload) => bots.chats(str(payload?.botId)),
    'bot.soul.read': async (payload) => bots.soul(str(payload?.botId)),
    'bot.soul.update': async (payload) => bots.updateSoul(str(payload?.botId), str(payload?.text)),
    'bot.memory.read': async (payload) => bots.memory(str(payload?.botId)),
    'bot.memory.update': async (payload) => bots.updateMemory(str(payload?.botId), str(payload?.text)),
    'bot.memory.forget': async (payload) =>
      bots.forget(str(payload?.botId), str(payload?.fact), { fuzzy: payload?.fuzzy === true }),
    'bot.memory.upkeep': async (payload) => bots.memoryUpkeep(str(payload?.botId), str(payload?.text)),
    'bot.memory.history': async (payload) => bots.memoryHistory(str(payload?.botId)),
    'bot.memory.undo': async (payload) => bots.memoryUndo(str(payload?.botId)),
    // ------------------------------------------------------------- P2 members
    'bot.member.list': async (payload) => bots.members(str(payload?.botId)),
    'bot.member.add': async (payload) => {
      const member = payload?.member
      if (typeof member !== 'object' || member === null) {
        throw new RpcFailure('bad-request', 'member is required', { issues: ['member'] })
      }
      const record = member as Record<string, unknown>
      return bots.addMember(str(payload?.botId), {
        id: str(record.id),
        name: str(record.name) || str(record.id),
        source: str(record.source) as never,
        ...(typeof record.workspaceId === 'string' ? { workspaceId: record.workspaceId } : {}),
        ...(typeof record.avatarUrl === 'string' ? { avatarUrl: record.avatarUrl } : {}),
        ...(typeof record.kind === 'string' ? { kind: record.kind as never } : {}),
      })
    },
    'bot.member.remove': async (payload) =>
      bots.removeMember(str(payload?.botId), str(payload?.memberId), str(payload?.source)),
    // ------------------------------------------------------------- P4 folders
    'bot.folder.list': async () => bots.folderList(),
    'bot.folder.create': async (payload) =>
      bots.folderCreate({
        name: str(payload?.name),
        ...(typeof payload?.icon === 'string' ? { icon: payload.icon } : {}),
      }),
    'bot.folder.update': async (payload) => {
      const folderId = str(payload?.folderId)
      if (folderId.length === 0) throw new RpcFailure('bad-request', 'folderId is required', { issues: ['folderId is required'] })
      return bots.folderUpdate(folderId, {
        ...(typeof payload?.patch?.name === 'string' ? { name: payload.patch.name } : {}),
        ...(typeof payload?.patch?.icon === 'string' ? { icon: payload.patch.icon } : {}),
        ...(typeof payload?.patch?.order === 'number' ? { order: payload.patch.order } : {}),
      })
    },
    'bot.folder.remove': async (payload) => {
      const folderId = str(payload?.folderId)
      if (folderId.length === 0) throw new RpcFailure('bad-request', 'folderId is required', { issues: ['folderId is required'] })
      return bots.folderRemove(folderId)
    },
    'bot.folder.move': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      return bots.folderMove(
        botId,
        typeof payload?.folderId === 'string' && payload.folderId.length > 0 ? payload.folderId : undefined,
      )
    },
    'bot.folder.reorder': async (payload) =>
      bots.folderReorder(
        Array.isArray(payload?.folderIds)
          ? payload.folderIds.filter((item: unknown): item is string => typeof item === 'string')
          : [],
      ),
    // ------------------------------------------------------------- P4 templates
    'bot.template.list': async () => ({ templates: BOT_TEMPLATES }),
    'bot.template.get': async (payload) => {
      const template = findBotTemplate(str(payload?.id))
      if (template === undefined) {
        throw new RpcFailure('bad-request', `template not found: ${str(payload?.id)}`, { issues: ['template not found'] })
      }
      return { template }
    },
    // ------------------------------------------------------------- P4 search
    'bot.search': async (payload) => {
      const query = str(payload?.query).trim().toLowerCase()
      if (query.length === 0) return { bots: [], items: [], chats: [] }
      const botHits: Array<{ id: string; name: string; purpose: string; folder: string }> = []
      const itemHits: Array<{ uid: string; botId: string; number: number; title: string; status: string }> = []
      const chatHits: Array<{ sessionId: string; botId: string; title: string }> = []
      for (const bot of bots.list().bots) {
        let soul = ''
        let memory = ''
        try {
          soul = bots.soul(bot.id).text.toLowerCase()
          memory = bots.memory(bot.id).text.toLowerCase()
        } catch {
          /* 读取失败忽略 */
        }
        if (
          bot.name.toLowerCase().includes(query) ||
          bot.purpose.toLowerCase().includes(query) ||
          bot.folder.toLowerCase().includes(query) ||
          soul.includes(query) ||
          memory.includes(query)
        ) {
          botHits.push({ id: bot.id, name: bot.name, purpose: bot.purpose, folder: bot.folder })
        }
        if (botHits.length >= 20) break
      }
      if (botItems !== undefined) {
        for (const bot of bots.list().bots) {
          const rows = botItems.list(bot.id, { limit: 100, includeSnoozed: true }).items
          for (const item of rows) {
            if (
              item.title.toLowerCase().includes(query) ||
              (item.description ?? '').toLowerCase().includes(query)
            ) {
              itemHits.push({ uid: item.uid, botId: bot.id, number: item.number, title: item.title, status: item.status })
            }
            if (itemHits.length >= 20) break
          }
          if (itemHits.length >= 20) break
        }
      }
      for (const bot of bots.list().bots) {
        for (const chat of bots.chats(bot.id).chats) {
          if (chat.title.toLowerCase().includes(query)) {
            chatHits.push({ sessionId: chat.sessionId, botId: bot.id, title: chat.title })
          }
          if (chatHits.length >= 20) break
        }
        if (chatHits.length >= 20) break
      }
      return { bots: botHits, items: itemHits, chats: chatHits }
    },
    // ------------------------------------------------------------- P4 usage / audit
    'bot.usage': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      const sessionIds = new Set(
        (sessions?.list().items ?? [])
          .filter((item) => item.botId === botId)
          .map((item) => item.sessionId),
      )
      const records = listUsage({ limit: 5_000 }).records.filter((record) => sessionIds.has(record.sessionId))
      const byModel = new Map<string, { provider: string; model: string; inputTokens: number; outputTokens: number; cost: number; calls: number }>()
      let inputTokens = 0
      let outputTokens = 0
      let cost = 0
      for (const record of records) {
        inputTokens += record.inputTokens
        outputTokens += record.outputTokens
        cost += record.total
        const key = `${record.provider}/${record.model}`
        const entry = byModel.get(key) ?? { provider: record.provider, model: record.model, inputTokens: 0, outputTokens: 0, cost: 0, calls: 0 }
        entry.inputTokens += record.inputTokens
        entry.outputTokens += record.outputTokens
        entry.cost += record.total
        entry.calls += 1
        byModel.set(key, entry)
      }
      return {
        sessions: sessionIds.size,
        calls: records.length,
        inputTokens,
        outputTokens,
        cost,
        byModel: [...byModel.values()].sort((left, right) => right.cost - left.cost),
      }
    },
    'bot.audit': async (payload) => {
      const botId = typeof payload?.botId === 'string' ? payload.botId : undefined
      const entries = auditLog
        .list(2_000)
        .filter((entry) => {
          if (botId !== undefined && botId.length > 0) {
            return entry.target === botId || entry.data?.botId === botId
          }
          return entry.type.startsWith('bot.')
        })
      return { entries }
    },
    // ------------------------------------------------------------- P4 reload
    'bot.reload': async () => {
      await reload?.()
      return { ok: true }
    },
  })
}
