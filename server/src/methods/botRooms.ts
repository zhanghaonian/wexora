/**
 * bot 群聊 RPC（P3）：`registerBotRoomMethods({ rooms })`。
 *
 * 形状：
 *   bot.room.list     → { rooms }
 *   bot.room.create   → { room }
 *   bot.room.get      → { room }
 *   bot.room.remove   → { removed: true }
 *   bot.room.post     → { messages }
 *   bot.room.messages → { messages }
 */
import type { BotRoomService } from '../services/botRooms.js'
import { RpcFailure } from '../rpc/protocol.js'
import { registerMethods } from '../rpc/router.js'

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function roomIdOf(payload: unknown): string {
  const id = str((payload as { roomId?: unknown } | null)?.roomId)
  if (id.length === 0) throw new RpcFailure('bad-request', 'roomId is required', { issues: ['roomId is required'] })
  return id
}

export function registerBotRoomMethods(deps: { rooms: BotRoomService }): void {
  const { rooms } = deps
  registerMethods({
    'bot.room.list': async () => rooms.list(),
    'bot.room.create': async (payload) => {
      const hostBotId = str(payload?.hostBotId)
      if (hostBotId.length === 0) throw new RpcFailure('bad-request', 'hostBotId is required', { issues: ['hostBotId'] })
      return rooms.create({
        name: str(payload?.name),
        hostBotId,
        memberBotIds: Array.isArray(payload?.memberBotIds)
          ? payload.memberBotIds.filter((item: unknown): item is string => typeof item === 'string')
          : [],
      })
    },
    'bot.room.get': async (payload) => ({ room: rooms.get(roomIdOf(payload)) }),
    'bot.room.remove': async (payload) => rooms.remove(roomIdOf(payload)),
    'bot.room.post': async (payload) =>
      rooms.post({
        roomId: roomIdOf(payload),
        text: str(payload?.text),
        ...(payload?.author === 'bot' ? { author: 'bot' as const } : {}),
        ...(typeof payload?.botId === 'string' ? { botId: payload.botId } : {}),
      }),
    'bot.room.messages': async (payload) => rooms.messagesFor(roomIdOf(payload)),
  })
}
