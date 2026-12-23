/**
 * bot 导入 RPC（P3）：`registerBotImportMethods({ importer })`。
 *
 * 形状：
 *   bot.import.plan  → BotImportPlan
 *   bot.import.apply → { bot, imported }
 */
import type { BotImportService } from '../services/botImport.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

export function registerBotImportMethods(deps: { importer: BotImportService }): void {
  const { importer } = deps
  registerMethods({
    'bot.import.plan': async (payload) => {
      const source = typeof payload?.path === 'string' ? payload.path : ''
      if (source.trim().length === 0) {
        throw new RpcFailure('bad-request', 'path is required', { issues: ['path is required'] })
      }
      return importer.plan(source)
    },
    'bot.import.apply': async (payload) => {
      const source = typeof payload?.path === 'string' ? payload.path : ''
      if (source.trim().length === 0) {
        throw new RpcFailure('bad-request', 'path is required', { issues: ['path is required'] })
      }
      const plan = importer.plan(source)
      return importer.apply(plan, typeof payload?.name === 'string' ? payload.name : undefined)
    },
  })
}
