/**
 * bot worker RPC（P3）：`registerBotWorkerMethods({ workers })`。
 *
 * 形状：
 *   bot.worker.list     → { workers }
 *   bot.worker.start    → { worker }
 *   bot.worker.stop     → { worker }
 *   bot.worker.resume   → { worker }
 *   bot.worker.linkPr   → { worker }
 *   bot.worker.cleanup  → { worker, removed }
 */
import type { BotWorkerService } from '../services/botWorkers.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function idOf(payload: unknown): string {
  const id = str((payload as { workerId?: unknown } | null)?.workerId)
  if (id.length === 0) throw new RpcFailure('bad-request', 'workerId is required', { issues: ['workerId is required'] })
  return id
}

export function registerBotWorkerMethods(deps: { workers: BotWorkerService }): void {
  const { workers } = deps
  registerMethods({
    'bot.worker.list': async (payload) => {
      const botId = typeof payload?.botId === 'string' ? payload.botId : undefined
      return workers.list(botId)
    },
    'bot.worker.start': async (payload) => {
      const botId = str(payload?.botId)
      if (botId.length === 0) throw new RpcFailure('bad-request', 'botId is required', { issues: ['botId is required'] })
      return workers.start({
        botId,
        ...(typeof payload?.itemUid === 'string' ? { itemUid: payload.itemUid } : {}),
        prompt: str(payload?.prompt),
        ...(typeof payload?.worktree === 'boolean' ? { worktree: payload.worktree } : {}),
        ...(typeof payload?.title === 'string' ? { title: payload.title } : {}),
      })
    },
    'bot.worker.stop': async (payload) => workers.stop(idOf(payload)),
    'bot.worker.resume': async (payload) =>
      workers.resume(idOf(payload), typeof payload?.prompt === 'string' ? payload.prompt : undefined),
    'bot.worker.linkPr': async (payload) => {
      const url = str(payload?.url)
      if (url.length === 0) throw new RpcFailure('bad-request', 'url is required', { issues: ['url is required'] })
      return workers.linkPr(idOf(payload), url)
    },
    'bot.worker.cleanup': async (payload) => workers.cleanup(idOf(payload)),
  })
}
