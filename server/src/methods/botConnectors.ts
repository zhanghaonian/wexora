/**
 * bot 连接器 RPC（P2）：`registerBotConnectorMethods({ connectors })`。
 *
 * 形状：
 *   bot.connector.list    → { connectors }
 *   bot.connector.add     → { connector }
 *   bot.connector.update  → { connector }
 *   bot.connector.remove  → { removed: true }
 *   bot.connector.test    → { ok, detail }
 *   bot.connector.path    → { path }
 */
import type { BotConnectorKind, BotConnectorService } from '../services/botConnectors.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function idOf(payload: unknown): string {
  const id = str((payload as { connectorId?: unknown } | null)?.connectorId)
  if (id.length === 0) throw new RpcFailure('bad-request', 'connectorId is required', { issues: ['connectorId is required'] })
  return id
}

function configOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function registerBotConnectorMethods(deps: { connectors: BotConnectorService }): void {
  const { connectors } = deps
  registerMethods({
    'bot.connector.list': async (payload) => {
      const botId = typeof payload?.botId === 'string' ? payload.botId : undefined
      return connectors.list(botId)
    },
    'bot.connector.add': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      const service = str(payload?.service) as BotConnectorKind
      return connectors.add({
        botId,
        service,
        name: str(payload?.name),
        config: configOf(payload?.config),
        ...(typeof payload?.credential === 'string' ? { credential: payload.credential } : {}),
        ...(typeof payload?.howToAsk === 'string' ? { howToAsk: payload.howToAsk } : {}),
      })
    },
    'bot.connector.update': async (payload) => {
      const patch: Parameters<BotConnectorService['update']>[1] = {}
      if (typeof payload?.patch?.name === 'string') patch.name = payload.patch.name
      if (payload?.patch?.config !== undefined) patch.config = configOf(payload.patch.config)
      if (typeof payload?.patch?.enabled === 'boolean') patch.enabled = payload.patch.enabled
      if (typeof payload?.patch?.howToAsk === 'string') patch.howToAsk = payload.patch.howToAsk
      if (typeof payload?.patch?.credential === 'string') patch.credential = payload.patch.credential
      return connectors.update(idOf(payload), patch)
    },
    'bot.connector.remove': async (payload) => connectors.remove(idOf(payload)),
    'bot.connector.test': async (payload) => connectors.test(idOf(payload)),
    'bot.connector.path': async (payload) => ({
      path: `/api/bot-connector/${idOf(payload)}`,
    }),
  })
}
