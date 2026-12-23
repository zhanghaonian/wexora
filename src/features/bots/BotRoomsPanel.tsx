/**
 * 群聊面板（P3）：创建房间、打开房间、删除房间。
 */

import React from 'react'
import type { BotRecord, BotsHost, BotRoom } from './host'
import type { Translate } from './locales'
import { Button, IconTile, Tag } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'
import { openRoomTab } from '@/features/preview/right-panel-store'
import { avatarGlyph, avatarTint } from './visual'

export interface BotRoomsPanelProps {
  botId: string
  host: BotsHost
  t: Translate
}

export function BotRoomsPanel(props: BotRoomsPanelProps): React.JSX.Element {
  const { botId, host, t } = props
  const [rooms, setRooms] = React.useState<BotRoom[]>([])
  const [bots, setBots] = React.useState<BotRecord[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [name, setName] = React.useState('')
  const [members, setMembers] = React.useState<string[]>([])
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      setRooms(await host.listRooms())
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [host])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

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

  const guard = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : String(reason))
  }

  const toggleMember = (botId_: string): void => {
    setMembers((prev) =>
      prev.includes(botId_) ? prev.filter((item) => item !== botId_) : [...prev, botId_],
    )
  }

  const create = async (): Promise<void> => {
    if (name.trim().length === 0) return
    try {
      const room = await host.createRoom({
        name: name.trim(),
        hostBotId: botId,
        memberBotIds: members.filter((item) => item !== botId),
      })
      setName('')
      setMembers([])
      await refresh()
      openRoomTab(room.id, room.name)
    } catch (reason) {
      guard(reason)
    }
  }

  const remove = async (room: BotRoom): Promise<void> => {
    try {
      await host.removeRoom(room.id)
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  const candidates = bots.filter((bot) => bot.id !== botId)

  return (
    <div className="wx-bot-panel">
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('rooms')}</h4>
          <p className="wx-bot-panel-hint">{t('noRoomsHint')}</p>
        </div>
        <div className="wx-bot-panel-form">
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder={t('roomName')} aria-label={t('roomName')} />
          {candidates.length > 0 ? (
            <div className="wx-bot-panel-members">
              <span className="wx-bot-panel-meta">{t('roomMembers')}</span>
              {candidates.map((bot) => (
                <button
                  key={bot.id}
                  type="button"
                  className="wx-bot-panel-member"
                  data-active={members.includes(bot.id)}
                  onClick={() => toggleMember(bot.id)}
                >
                  <IconTile
                    glyph={avatarGlyph(bot)}
                    name={bot.name}
                    size={20}
                    tint={avatarTint(bot.avatar?.color)}
                  />
                  {bot.name}
                </button>
              ))}
            </div>
          ) : null}
          <div className="wx-bot-panel-form-foot">
            <Button primary disabled={name.trim().length === 0} onClick={() => void create()}>
              {t('add')}
            </Button>
          </div>
        </div>
      </section>

      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {rooms.length === 0 ? <div className="wx-bot-panel-empty">{t('noRooms')}</div> : null}

      {rooms.map((room) => {
        const memberNames = room.memberBotIds.map(
          (id) => bots.find((bot) => bot.id === id)?.name ?? id,
        )
        return (
          <section key={room.id} className="wx-bot-panel-row">
            <div className="wx-bot-panel-main">
              <div className="wx-bot-panel-title-line">
                <strong className="wx-bot-panel-name">{room.name}</strong>
                <Tag>{t('roomMembers')} · {room.memberBotIds.length}</Tag>
              </div>
              {memberNames.length > 0 ? (
                <span className="wx-bot-panel-meta">{memberNames.join(' · ')}</span>
              ) : null}
            </div>
            <div className="wx-bot-panel-actions">
              <Button onClick={() => openRoomTab(room.id, room.name)}>{t('open')}</Button>
              <Button onClick={() => void remove(room)}>{t('remove')}</Button>
            </div>
          </section>
        )
      })}
    </div>
  )
}
