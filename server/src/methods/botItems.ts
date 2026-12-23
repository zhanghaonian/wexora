/**
 * bot 工作项 RPC（P1）：`registerBotItemMethods({ botItems })`。
 *
 * 形状：
 *   bot.item.list     → { items, hasMore, needsYou }
 *   bot.item.get      → { item, events, links }
 *   bot.item.create   → { item }
 *   bot.item.update   → { item }
 *   bot.item.status   → { item }
 *   bot.item.comment  → { item, event }
 *   bot.item.ask      → { item }
 *   bot.item.answer   → { item }
 *   bot.item.assign   → { item }
 *   bot.item.link     → { item, links }
 *   bot.item.snooze   → { item }
 *   bot.item.unsnooze → { item }
 *   bot.item.remove   → { removed: true }
 *   bot.item.counts   → { needsYou, working, planned, done }
 */
import type { BotItemActor, BotItemChatKind, BotItemService, BotItemStatus } from '../services/botItems.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function itemUidOf(payload: unknown): string {
  const uid = str((payload as { itemUid?: unknown } | null)?.itemUid)
  if (uid.length === 0) throw new RpcFailure('bad-request', 'itemUid is required', { issues: ['itemUid is required'] })
  return uid
}

function versionOf(payload: unknown): number | undefined {
  const value = (payload as { expectedVersion?: unknown } | null)?.expectedVersion
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : undefined
}

function actorOf(payload: unknown): BotItemActor | undefined {
  const value = (payload as { actor?: unknown } | null)?.actor
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.kind === 'bot' && typeof record.botId === 'string' && typeof record.chatId === 'string') {
    return { kind: 'bot', botId: record.botId, chatId: record.chatId }
  }
  if (record.kind === 'owner') return { kind: 'owner' }
  if (record.kind === 'system' && typeof record.why === 'string') return { kind: 'system', why: record.why }
  return undefined
}

function statusOf(value: unknown): BotItemStatus {
  if (
    value === 'planned' || value === 'working' || value === 'waiting' ||
    value === 'needs_you' || value === 'done' || value === 'canceled'
  ) {
    return value
  }
  throw new RpcFailure('bad-request', 'invalid item status', { issues: ['invalid item status'] })
}

function chatKindOf(value: unknown): BotItemChatKind {
  if (
    value === 'home' || value === 'chat' || value === 'thread' ||
    value === 'automation' || value === 'worker' || value === 'room'
  ) {
    return value
  }
  return 'chat'
}

export function registerBotItemMethods(deps: { botItems: BotItemService }): void {
  const { botItems } = deps
  registerMethods({
    'bot.item.list': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      const status = payload?.status === undefined ? undefined : statusOf(payload.status)
      const result = botItems.list(botId, {
        ...(status === undefined ? {} : { status }),
        ...(typeof payload?.limit === 'number' ? { limit: payload.limit } : {}),
        ...(typeof payload?.cursor === 'number' ? { cursor: payload.cursor } : {}),
        ...(payload?.includeSnoozed === true ? { includeSnoozed: true } : {}),
      })
      return { ...result, needsYou: botItems.needsYouCount(botId) }
    },
    'bot.item.get': async (payload) => {
      const uid = itemUidOf(payload)
      const { item } = botItems.get(uid)
      return { item, events: botItems.eventsFor(uid), links: botItems.linksFor(uid) }
    },
    'bot.item.create': async (payload) => {
      const botId = str(payload?.botId)
      const chatId = str(payload?.chatId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      if (chatId.length === 0) throw new RpcFailure('bad-request', 'chatId is required', { issues: ['chatId is required'] })
      return botItems.create({
        botId,
        chatId,
        title: str(payload?.title),
        ...(typeof payload?.description === 'string' ? { description: payload.description } : {}),
        ...(typeof payload?.doneMeans === 'string' ? { doneMeans: payload.doneMeans } : {}),
        ...(payload?.source !== null && typeof payload?.source === 'object'
          ? {
              source: {
                kind: chatKindOf((payload.source as { kind?: unknown }).kind),
                title: typeof (payload.source as { title?: unknown }).title === 'string'
                  ? (payload.source as { title: string }).title
                  : null,
              },
            }
          : {}),
        ...(payload?.madeBy !== null && typeof payload?.madeBy === 'object'
          ? {
              madeBy: {
                botId: str((payload.madeBy as { botId?: unknown }).botId),
                chatId: str((payload.madeBy as { chatId?: unknown }).chatId),
              },
            }
          : {}),
        ...(actorOf(payload) === undefined ? {} : { actor: actorOf(payload) }),
      })
    },
    'bot.item.update': async (payload) => {
      const patch: { title?: string; description?: string; doneMeans?: string } = {}
      if (typeof payload?.patch?.title === 'string') patch.title = payload.patch.title
      if (typeof payload?.patch?.description === 'string') patch.description = payload.patch.description
      if (typeof payload?.patch?.doneMeans === 'string') patch.doneMeans = payload.patch.doneMeans
      return botItems.update(itemUidOf(payload), patch, {
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
        ...(actorOf(payload) === undefined ? {} : { actor: actorOf(payload) }),
      })
    },
    'bot.item.status': async (payload) => {
      return botItems.status(itemUidOf(payload), statusOf(payload?.status), {
        ...(typeof payload?.note === 'string' ? { note: payload.note } : {}),
        ...(typeof payload?.waitReason === 'string' ? { waitReason: payload.waitReason } : {}),
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
        ...(actorOf(payload) === undefined ? {} : { actor: actorOf(payload) }),
      })
    },
    'bot.item.comment': async (payload) => {
      return botItems.comment(itemUidOf(payload), str(payload?.text), {
        ...(Array.isArray(payload?.files)
          ? { files: payload.files.filter((item: unknown): item is string => typeof item === 'string') }
          : {}),
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
        ...(actorOf(payload) === undefined ? {} : { actor: actorOf(payload) }),
      })
    },
    'bot.item.ask': async (payload) => {
      return botItems.ask(itemUidOf(payload), str(payload?.question), {
        ...(Array.isArray(payload?.options)
          ? { options: payload.options.filter((item: unknown): item is string => typeof item === 'string') }
          : {}),
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
        ...(actorOf(payload) === undefined ? {} : { actor: actorOf(payload) }),
      })
    },
    'bot.item.answer': async (payload) => {
      return botItems.answer(itemUidOf(payload), str(payload?.answer), {
        ...(typeof payload?.option === 'string' ? { option: payload.option } : {}),
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
      })
    },
    'bot.item.assign': async (payload) => {
      const assignee = payload?.assignee
      if (typeof assignee !== 'object' || assignee === null) {
        throw new RpcFailure('bad-request', 'assignee is required', { issues: ['assignee'] })
      }
      const record = assignee as Record<string, unknown>
      if (record.kind === 'owner') {
        return botItems.assign(itemUidOf(payload), { kind: 'owner' }, {
          ...(typeof payload?.note === 'string' ? { note: payload.note } : {}),
          ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
        })
      }
      if (record.kind === 'bot') {
        return botItems.assign(itemUidOf(payload), { kind: 'bot', botId: str(record.botId) }, {
          ...(typeof payload?.note === 'string' ? { note: payload.note } : {}),
          ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
        })
      }
      throw new RpcFailure('bad-request', 'assignee must be owner or bot', { issues: ['assignee'] })
    },
    'bot.item.link': async (payload) => {
      const uid = itemUidOf(payload)
      const result = botItems.link(uid, str(payload?.kind) as never, str(payload?.ref), {
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
      })
      return { ...result, links: botItems.linksFor(uid) }
    },
    'bot.item.snooze': async (payload) => {
      return botItems.snooze(itemUidOf(payload), typeof payload?.until === 'number' ? payload.until : undefined, {
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
      })
    },
    'bot.item.unsnooze': async (payload) => {
      return botItems.unsnooze(itemUidOf(payload), {
        ...(versionOf(payload) === undefined ? {} : { expectedVersion: versionOf(payload) }),
      })
    },
    'bot.item.remove': async (payload) => botItems.remove(itemUidOf(payload)),
    'bot.item.counts': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      return botItems.counts(botId)
    },
  })
}
