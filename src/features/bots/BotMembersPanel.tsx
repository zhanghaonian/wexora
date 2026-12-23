/**
 * who-can-ask 面板（P2）：bot 成员名单。
 *
 * owner 永远可以提问；这里添加的是连接器里的外部用户。
 */

import React from 'react'
import type { BotMember, BotsHost } from './host'
import type { Translate } from './locales'
import { Button, Tag } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'

export interface BotMembersPanelProps {
  botId: string
  host: BotsHost
  t: Translate
}

const SOURCES = ['telegram', 'feishu', 'lark', 'slack', 'discord', 'github', 'linear'] as const

type Source = (typeof SOURCES)[number]

export function BotMembersPanel(props: BotMembersPanelProps): React.JSX.Element {
  const { botId, host, t } = props
  const [rows, setRows] = React.useState<BotMember[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [memberId, setMemberId] = React.useState('')
  const [name, setName] = React.useState('')
  const [source, setSource] = React.useState<Source>('telegram')
  const [workspaceId, setWorkspaceId] = React.useState('')
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      setRows(await host.listMembers(botId))
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [botId, host])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  const guard = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : String(reason))
  }

  const add = async (): Promise<void> => {
    if (memberId.trim().length === 0) return
    try {
      setRows(
        await host.addMember(botId, {
          id: memberId.trim(),
          name: name.trim().length > 0 ? name.trim() : memberId.trim(),
          source,
          ...(workspaceId.trim().length > 0 ? { workspaceId: workspaceId.trim() } : {}),
        }),
      )
      setMemberId('')
      setName('')
      setWorkspaceId('')
      setError(null)
    } catch (reason) {
      guard(reason)
    }
  }

  const remove = async (member: BotMember): Promise<void> => {
    try {
      setRows(await host.removeMember(botId, member.id, member.source))
    } catch (reason) {
      guard(reason)
    }
  }

  return (
    <div className="wx-bot-panel">
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('newMember')}</h4>
          <p className="wx-bot-panel-hint">{t('noMembersHint')}</p>
        </div>
        <div className="wx-bot-panel-form">
          <select value={source} onChange={(event) => setSource(event.target.value as Source)} aria-label={t('source')}>
            {SOURCES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <input value={memberId} onChange={(event) => setMemberId(event.target.value)} placeholder={t('memberId')} aria-label={t('memberId')} />
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder={t('memberName')} aria-label={t('memberName')} />
          <input value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)} placeholder={t('workspace')} aria-label={t('workspace')} />
          <div className="wx-bot-panel-form-foot">
            <Button primary disabled={memberId.trim().length === 0} onClick={() => void add()}>{t('add')}</Button>
          </div>
        </div>
      </section>

      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {rows.length === 0 ? <div className="wx-bot-panel-empty">{t('noMembers')}</div> : null}

      {rows.map((member) => (
        <section key={`${member.source}:${member.id}:${member.workspaceId ?? ''}`} className="wx-bot-panel-row">
          <div className="wx-bot-panel-main">
            <div className="wx-bot-panel-title-line">
              <strong className="wx-bot-panel-name">{member.name}</strong>
              <Tag>{member.source}</Tag>
            </div>
            <span className="wx-bot-panel-meta">{member.id}</span>
            {member.workspaceId !== undefined ? (
              <span className="wx-bot-panel-meta">{t('workspace')}：{member.workspaceId}</span>
            ) : null}
          </div>
          <div className="wx-bot-panel-actions">
            <Button onClick={() => void remove(member)}>{t('remove')}</Button>
          </div>
        </section>
      ))}
    </div>
  )
}
