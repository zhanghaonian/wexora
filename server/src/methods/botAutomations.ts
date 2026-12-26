/**
 * bot 自动化 RPC（P2）：`registerBotAutomationMethods({ automations })`。
 *
 * 形状：
 *   bot.automation.list     → { automations }
 *   bot.automation.get      → { automation }
 *   bot.automation.create   → { automation }
 *   bot.automation.update   → { automation }
 *   bot.automation.pause    → { automation }
 *   bot.automation.resume   → { automation }
 *   bot.automation.remove   → { removed: true }
 *   bot.automation.runNow   → { run }
 *   bot.automation.history  → { runs }
 */
import { isSupportedTimeZone } from '../services/botAutomations.js'
import type {
  BotAutomationEvent,
  BotAutomationSchedule,
  BotAutomationService,
  BotAutomationWebhook,
} from '../services/botAutomations.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function idOf(payload: unknown): string {
  const id = str((payload as { automationId?: unknown } | null)?.automationId)
  if (id.length === 0) throw new RpcFailure('bad-request', 'automationId is required', { issues: ['automationId is required'] })
  return id
}

function scheduleOf(value: unknown): BotAutomationSchedule | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const kind = record.kind
  if (
    kind !== 'interval' && kind !== 'daily' && kind !== 'weekdays' &&
    kind !== 'weekly' && kind !== 'cron' && kind !== 'rrule'
  ) {
    return undefined
  }
  // A-4：非法 / 不支持的时区直接拒绝，绝不静默按系统时区跑。
  if (typeof record.timeZone === 'string' && record.timeZone.trim().length > 0 && !isSupportedTimeZone(record.timeZone)) {
    throw new RpcFailure('bad-request', `unsupported timeZone: ${record.timeZone}`, { issues: [`timeZone not supported: ${record.timeZone}`] })
  }
  return {
    kind,
    expr: str(record.expr),
    ...(typeof record.timeZone === 'string' && record.timeZone.trim().length > 0 ? { timeZone: record.timeZone.trim() } : {}),
  }
}

function eventOf(value: unknown): BotAutomationEvent | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const source = record.source
  if (typeof source !== 'string' || source.length === 0) return undefined
  return {
    source: source as BotAutomationEvent['source'],
    filter:
      record.filter !== null && typeof record.filter === 'object' && !Array.isArray(record.filter)
        ? (record.filter as Record<string, unknown>)
        : {},
  }
}

function webhookOf(value: unknown): BotAutomationWebhook | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  return {
    ...(typeof record.token === 'string' && record.token.length > 0 ? { token: record.token } : {}),
    ...(typeof record.signingSecretRef === 'string' ? { signingSecretRef: record.signingSecretRef } : {}),
  }
}

function reportOf(value: unknown): { kind: 'chat' | 'connector'; id?: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.kind !== 'chat' && record.kind !== 'connector') return undefined
  return {
    kind: record.kind,
    ...(typeof record.id === 'string' ? { id: record.id } : {}),
  }
}

export function registerBotAutomationMethods(deps: { automations: BotAutomationService }): void {
  const { automations } = deps
  registerMethods({
    'bot.automation.list': async (payload) => {
      const botId = typeof payload?.botId === 'string' ? payload.botId : undefined
      return automations.list(botId)
    },
    'bot.automation.get': async (payload) => ({ automation: automations.get(idOf(payload)) }),
    'bot.automation.create': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      const kind = payload?.kind
      if (kind !== 'schedule' && kind !== 'event' && kind !== 'webhook') {
        throw new RpcFailure('bad-request', 'kind must be schedule | event | webhook', { issues: ['kind'] })
      }
      return automations.create({
        botId,
        name: str(payload?.name),
        kind,
        ...(kind === 'schedule' ? { schedule: scheduleOf(payload?.schedule) } : {}),
        ...(kind === 'event' ? { event: eventOf(payload?.event) } : {}),
        ...(kind === 'webhook' ? { webhook: webhookOf(payload?.webhook) } : {}),
        prompt: str(payload?.prompt),
        ...(typeof payload?.chatId === 'string' ? { chatId: payload.chatId } : {}),
        ...(payload?.reportTo !== undefined ? { reportTo: reportOf(payload.reportTo) } : {}),
        ...(typeof payload?.lookAround === 'boolean' ? { lookAround: payload.lookAround } : {}),
        ...(typeof payload?.memoryUpkeep === 'boolean' ? { memoryUpkeep: payload.memoryUpkeep } : {}),
        ...(typeof payload?.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
      })
    },
    'bot.automation.update': async (payload) => {
      const patch: Parameters<BotAutomationService['update']>[1] = {}
      if (typeof payload?.patch?.name === 'string') patch.name = payload.patch.name
      if (typeof payload?.patch?.prompt === 'string') patch.prompt = payload.patch.prompt
      if (payload?.patch?.schedule !== undefined) patch.schedule = scheduleOf(payload.patch.schedule)
      if (payload?.patch?.event !== undefined) patch.event = eventOf(payload.patch.event)
      if (payload?.patch?.webhook !== undefined) patch.webhook = webhookOf(payload.patch.webhook)
      if (typeof payload?.patch?.chatId === 'string') patch.chatId = payload.patch.chatId
      if (payload?.patch?.reportTo !== undefined) patch.reportTo = reportOf(payload.patch.reportTo)
      if (typeof payload?.patch?.lookAround === 'boolean') patch.lookAround = payload.patch.lookAround
      if (typeof payload?.patch?.memoryUpkeep === 'boolean') patch.memoryUpkeep = payload.patch.memoryUpkeep
      if (typeof payload?.patch?.enabled === 'boolean') patch.enabled = payload.patch.enabled
      return automations.update(idOf(payload), patch)
    },
    'bot.automation.pause': async (payload) => automations.pause(idOf(payload)),
    'bot.automation.resume': async (payload) => automations.resume(idOf(payload)),
    'bot.automation.remove': async (payload) => automations.remove(idOf(payload)),
    'bot.automation.runNow': async (payload) => ({ run: await automations.runNow(idOf(payload)) }),
    'bot.automation.history': async (payload) => automations.history(
      idOf(payload),
      typeof payload?.limit === 'number' ? payload.limit : 50,
    ),
  })
}
