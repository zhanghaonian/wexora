/**
 * 群聊视图（P3）：房间消息 + 发送；@botName 触发对应 bot。
 *
 * 消息按纯文本渲染（React 转义），@提及只做高亮，不注入 HTML。
 * 样式统一走 `bots.css`。
 */

import { useT } from '../i18n-bridge'
import { BOTS_NS , Translate } from './locales'
import React from 'react'
import type { BotRecord, BotRoom, BotRoomMessage, BotsHost } from './host'
import { ensureBotsCss } from './styles'
import { usePoll } from '@/features/shared/use-poll'

export interface BotRoomViewProps {
  roomId: string
  host: BotsHost
  t: Translate
}

function time(value: number): string {
  return new Date(value).toLocaleTimeString()
}

/** 把 `@名字` 拆成文本 + 高亮片段；名字来自后端，仍按文本节点渲染。 */
function renderText(text: string, names: Map<string, string>): React.ReactNode[] {
  const parts = text.split(/(@[^\s@]+)/g)
  return parts.map((part, index) => {
    if (!part.startsWith('@')) return <React.Fragment key={index}>{part}</React.Fragment>
    const name = part.slice(1)
    const known = names.has(name) || [...names.values()].includes(name)
    return (
      <span key={index} className="wx-bot-room-mention" data-known={known ? 'true' : 'false'}>
        {part}
      </span>
    )
  })
}

export function BotRoomView(props: BotRoomViewProps): React.JSX.Element {
  const tUi = useT(BOTS_NS);
  const { roomId, host, t } = props
  const [room, setRoom] = React.useState<BotRoom | null>(null)
  const [bots, setBots] = React.useState<BotRecord[]>([])
  const [messages, setMessages] = React.useState<BotRoomMessage[]>([])
  const [text, setText] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const listRef = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  // U-14：共享中枢按 roomId 单实例轮询，切房间自动切换订阅 key。
  const roomPoll = usePoll(
    `bot-room:${roomId}`,
    async () => {
      const [rooms, next] = await Promise.all([host.listRooms(), host.roomMessages(roomId)])
      return { room: rooms.find((item) => item.id === roomId) ?? null, next }
    },
    3_000,
  )
  React.useEffect(() => {
    if (roomPoll.revision === 0) return
    if (roomPoll.data !== undefined) {
      setRoom(roomPoll.data.room)
      setMessages(roomPoll.data.next)
      setError(null)
    } else if (roomPoll.error !== undefined) {
      setError(roomPoll.error instanceof Error ? roomPoll.error.message : String(roomPoll.error))
    }
  }, [roomPoll.revision, roomPoll.data, roomPoll.error])

  React.useEffect(() => {
    let alive = true
    void host
      .list()
      .then((value) => {
        if (alive) setBots(value.bots)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [host])

  // 新消息到达时滚到底部（用户正在翻历史则不打断）。
  React.useEffect(() => {
    const node = listRef.current
    if (node === null) return
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 48
    if (nearBottom) node.scrollTop = node.scrollHeight
  }, [messages.length])

  const names = React.useMemo(() => {
    const map = new Map<string, string>()
    for (const bot of bots) {
      map.set(bot.id, bot.name)
      map.set(bot.name, bot.name)
    }
    return map
  }, [bots])

  const memberBots = React.useMemo(
    () => (room?.memberBotIds ?? []).map((id) => bots.find((bot) => bot.id === id)).filter((bot): bot is BotRecord => bot !== undefined),
    [room, bots],
  )

  const send = async (): Promise<void> => {
    if (text.trim().length === 0 || busy) return
    setBusy(true)
    try {
      setMessages(await host.postRoom(roomId, text.trim()))
      setText('')
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const insertMention = (name: string): void => {
    setText((prev) => (prev.length === 0 || prev.endsWith(' ') ? `${prev}@${name} ` : `${prev} @${name} `))
  }

  return (
    <div className="wx-bot-room">
      <div className="wx-bot-room-head">
        <strong>{room?.name ?? t('rooms')}</strong>
        {room !== null ? <span>{room.memberBotIds.length} bots</span> : null}
      </div>
      {error !== null ? <div className="wx-bot-panel-error" role="alert">{error}</div> : null}
      <div className="wx-bot-room-messages" ref={listRef} aria-live="polite">
        {messages.length === 0 ? <div className="wx-bot-panel-empty">{tUi('noMessagesYetMentionA')}</div> : null}
        {messages.map((message) => (
          <div key={message.id} className="wx-bot-room-msg" data-author={message.author}>
            <div className="wx-bot-room-meta">
              <span>{message.author === 'owner' ? 'owner' : names.get(message.botId ?? '') ?? message.botId ?? 'bot'}</span>
              <span>{time(message.createdAt)}</span>
            </div>
            <div className="wx-bot-room-text">{renderText(message.text, names)}</div>
          </div>
        ))}
      </div>
      {memberBots.length > 0 ? (
        <div className="wx-bot-room-mentions">
          {memberBots.map((bot) => (
            <button
              key={bot.id}
              type="button"
              className="wx-bot-room-mention-chip"
              onClick={() => insertMention(bot.name)}
              title={`@${bot.name}`}
            >
              @{bot.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="wx-bot-room-input">
        <input
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={tUi('botnameMessage')}
          aria-label={tUi('message')}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <button type="button" disabled={busy || text.trim().length === 0} onClick={() => void send()}>
          {t('add')}
        </button>
      </div>
    </div>
  )
}
