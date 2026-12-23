/**
 * bot 群聊（P3）：多个 bot 的房间；@提及触发；回复回到房间。
 *
 * 存储：`data/bot-rooms.json`（房间 + 消息）。
 * 房间不是 dsh 会话，而是自定义视图；被 @ 的 bot 在它的 Home Chat 里跑，
 * 最终回复作为一条 bot 消息回到房间。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'
import { eventBus } from './events.js'

// ------------------------------------------------------------------ 类型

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

export interface BotRoomHooks {
  homeChat(botId: string): string | undefined
  prompt(sessionId: string, text: string): Promise<void> | void
  isRunning(sessionId: string): boolean
  finalText(sessionId: string): string | undefined
  /** bot 显示名（@提及解析用）。 */
  botName(botId: string): string | undefined
}

// ------------------------------------------------------------------ 服务

export class BotRoomService {
  private readonly file = path.join(ensureDataDir(), 'bot-rooms.json')
  private rooms: BotRoom[] = []
  private messages = new Map<string, BotRoomMessage[]>()

  constructor(private readonly hooks: BotRoomHooks) {
    this.load()
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(raw) as { rooms?: BotRoom[]; messages?: Record<string, BotRoomMessage[]> }
      this.rooms = Array.isArray(parsed.rooms) ? parsed.rooms : []
      this.messages = new Map(Object.entries(parsed.messages ?? {}))
    } catch {
      this.rooms = []
      this.messages = new Map()
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(
      this.file,
      JSON.stringify({ rooms: this.rooms, messages: Object.fromEntries(this.messages) }),
      'bot-rooms.json',
    )
  }

  /** 从磁盘重建内存索引（备份恢复后）。 */
  reload(): void {
    this.rooms = []
    this.messages.clear()
    this.load()
  }

  list(): { rooms: BotRoom[] } {
    return { rooms: [...this.rooms] }
  }

  get(roomId: string): BotRoom {
    const found = this.rooms.find((room) => room.id === roomId)
    if (found === undefined) {
      throw new RpcFailure('room-not-found', `room "${roomId}" not found`, { roomId })
    }
    return found
  }

  create(input: { name: string; hostBotId: string; memberBotIds: string[] }): { room: BotRoom } {
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : ''
    if (name.length === 0) throw new RpcFailure('bad-request', 'name is required', { issues: ['name'] })
    const members = [...new Set([input.hostBotId, ...input.memberBotIds])]
    const room: BotRoom = {
      id: `room-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      hostBotId: input.hostBotId,
      memberBotIds: members,
      createdAt: Date.now(),
    }
    this.rooms.push(room)
    this.messages.set(room.id, [])
    this.persist()
    return { room }
  }

  remove(roomId: string): { removed: true } {
    this.get(roomId)
    this.rooms = this.rooms.filter((room) => room.id !== roomId)
    this.messages.delete(roomId)
    this.persist()
    return { removed: true }
  }

  removeMember(roomId: string, botId: string): { room: BotRoom } {
    const room = this.get(roomId)
    room.memberBotIds = room.memberBotIds.filter((id) => id !== botId)
    this.persist()
    return { room }
  }

  messagesFor(roomId: string): { messages: BotRoomMessage[] } {
    this.get(roomId)
    return { messages: [...(this.messages.get(roomId) ?? [])] }
  }

  async post(input: {
    roomId: string
    text: string
    author?: 'owner' | 'bot'
    botId?: string
  }): Promise<{ messages: BotRoomMessage[] }> {
    const room = this.get(input.roomId)
    const text = typeof input.text === 'string' ? input.text.trim().slice(0, 8_000) : ''
    if (text.length === 0) throw new RpcFailure('bad-request', 'text is required', { issues: ['text'] })
    const author = input.author === 'bot' ? 'bot' : 'owner'
    const message: BotRoomMessage = {
      id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      roomId: room.id,
      author,
      ...(input.botId === undefined ? {} : { botId: input.botId }),
      text,
      createdAt: Date.now(),
    }
    const rows = this.messages.get(room.id) ?? []
    rows.push(message)
    this.messages.set(room.id, rows)
    this.persist()
    eventBus.publishMux('bot/room-message', { type: 'bot/room-message', roomId: room.id, message })

    // @提及：解析 @<botName>；命中的 member bot 在它的 Home Chat 里跑。
    const mentioned = room.memberBotIds.filter((botId) => {
      if (author === 'bot' && input.botId === botId) return false
      const name = this.hooks.botName(botId)
      return name !== undefined && text.includes(`@${name}`)
    })
    for (const botId of mentioned) {
      const chatId = this.hooks.homeChat(botId)
      if (chatId === undefined) continue
      // 说话人：owner 或发消息的 bot（不是被提及的 bot）。
      const speaker =
        author === 'owner'
          ? 'owner'
          : input.botId === undefined
            ? 'bot'
            : this.hooks.botName(input.botId) ?? 'bot'
      try {
        await this.hooks.prompt(chatId, `[room ${room.name}] ${speaker}: ${text}`)
        await this.waitFor(chatId)
        const reply = this.hooks.finalText(chatId) ?? ''
        if (reply.length > 0) {
          const botMessage: BotRoomMessage = {
            id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            roomId: room.id,
            author: 'bot',
            botId,
            text: reply,
            createdAt: Date.now(),
          }
          rows.push(botMessage)
          this.messages.set(room.id, rows)
          this.persist()
          eventBus.publishMux('bot/room-message', { type: 'bot/room-message', roomId: room.id, message: botMessage })
        }
      } catch (error) {
        console.warn(`[wexora-server] 群聊 bot 回复失败（${botId}）：`, error)
      }
    }
    return { messages: [...rows] }
  }

  private async waitFor(sessionId: string): Promise<void> {
    // timer unref：验证脚本里 isRunning 可能一直为 true，不能挂住进程。
    await sleep(100)
    const deadline = Date.now() + 30 * 60_000
    while (Date.now() < deadline) {
      if (!this.hooks.isRunning(sessionId)) return
      await sleep(250)
    }
    throw new Error('room turn timed out')
  }
}

/** 轮询休眠（不要 unref：见 botWorkers 同名函数）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
