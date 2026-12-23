/**
 * 新建 bot 对话框：模板 / 名字 / 一句话职责 / 头像 / 权限。
 *
 * 创建成功后由父组件（侧栏 / 页面）归档 Home Chat 并打开会话。
 */

import React from 'react'
import type { BotPermissionMode, BotAvatar, BotTemplate, BotsHost } from './host'
import type { Translate } from './locales'
import { Button, IconTile, Modal } from '@/features/plugins/components'
import { AVATAR_COLORS, avatarTint } from './visual'
import { ensureBotsCss } from './styles'

export interface NewBotDialogProps {
  open: boolean
  creating: boolean
  t: Translate
  host: BotsHost
  error?: string | null
  onClose: () => void
  onCreate: (input: {
    name: string
    purpose: string
    avatar: BotAvatar
    permissionMode: BotPermissionMode
    templateId?: string
  }) => Promise<void>
}

export function NewBotDialog(props: NewBotDialogProps): React.JSX.Element | null {
  const { open, creating, t } = props
  const [name, setName] = React.useState('')
  const [purpose, setPurpose] = React.useState('')
  const [kind, setKind] = React.useState<'initials' | 'emoji'>('initials')
  const [emoji, setEmoji] = React.useState('🤖')
  const [color, setColor] = React.useState<string>('sky')
  const [permissionMode, setPermissionMode] = React.useState<BotPermissionMode>('workspace-write')
  const [templates, setTemplates] = React.useState<BotTemplate[]>([])
  const [templateId, setTemplateId] = React.useState('')

  React.useEffect(() => {
    if (!open) return
    let alive = true
    void props.host
      .listTemplates()
      .then((value) => {
        if (alive) setTemplates(value)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [open, props.host])

  React.useEffect(() => {
    if (open) {
      setName('')
      setPurpose('')
      setKind('initials')
      setEmoji('🤖')
      setColor('sky')
      setPermissionMode('workspace-write')
      setTemplateId('')
    }
  }, [open])

  React.useEffect(() => {
    if (open) ensureBotsCss()
  }, [open])

  if (!open) return null

  const avatar: BotAvatar =
    kind === 'emoji'
      ? { kind: 'emoji', text: emoji, color }
      : { kind: 'initials', text: Array.from(name.trim())[0]?.toUpperCase() ?? 'B', color }

  const submit = async (): Promise<void> => {
    if (name.trim().length === 0 || creating) return
    await props.onCreate({
      name: name.trim(),
      purpose: purpose.trim(),
      avatar,
      permissionMode,
      ...(templateId.length > 0 ? { templateId } : {}),
    })
  }

  return (
    <Modal
      open={open}
      title={t('newBot')}
      closeLabel={t('close')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{t('cancel')}</Button>
          <Button primary disabled={creating || name.trim().length === 0} onClick={() => void submit()}>
            {creating ? t('creating') : t('create')}
          </Button>
        </>
      }
    >
      <form
        className="wx-new-bot"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <label className="wx-new-bot-field">
          <span>{t('template')}</span>
          <select
            value={templateId}
            onChange={(event) => {
              const id = event.target.value
              setTemplateId(id)
              const template = templates.find((item) => item.id === id)
              if (template !== undefined) {
                setName(template.name)
                setPurpose(template.line)
              }
            }}
          >
            <option value="">{t('fromScratch')}</option>
            {templates.map((template) => (
              <option key={template.id} value={template.id}>{template.name} · {template.line}</option>
            ))}
          </select>
          {templateId.length > 0 ? (
            <em className="wx-bots-inline-hint">
              {templates.find((item) => item.id === templateId)?.firstChat ?? ''}
            </em>
          ) : null}
        </label>

        <label className="wx-new-bot-field">
          <span>{t('botName')}</span>
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('botNamePlaceholder')}
            maxLength={64}
          />
        </label>

        <label className="wx-new-bot-field">
          <span>{t('purpose')}</span>
          <input
            value={purpose}
            onChange={(event) => setPurpose(event.target.value)}
            placeholder={t('purposePlaceholder')}
            maxLength={200}
          />
        </label>

        <div className="wx-new-bot-field">
          <span>{t('avatar')}</span>
          <div className="wx-new-bot-avatar">
            <IconTile
              glyph={kind === 'emoji' ? emoji : avatar.text ?? 'B'}
              name={name || 'bot'}
              size={40}
              tint={avatarTint(color)}
            />
            <div className="wx-new-bot-segmented">
              <button type="button" data-active={kind === 'initials'} onClick={() => setKind('initials')}>
                {t('initials')}
              </button>
              <button type="button" data-active={kind === 'emoji'} onClick={() => setKind('emoji')}>
                {t('emoji')}
              </button>
            </div>
            {kind === 'emoji' ? (
              <input
                className="wx-new-bot-emoji"
                value={emoji}
                onChange={(event) => setEmoji(Array.from(event.target.value).slice(0, 2).join(''))}
                maxLength={4}
                aria-label={t('emoji')}
              />
            ) : null}
            <div className="wx-new-bot-swatches" role="group" aria-label={t('color')}>
              {AVATAR_COLORS.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="wx-new-bot-swatch"
                  data-active={color === item}
                  style={{ background: avatarTint(item) }}
                  aria-label={item}
                  title={item}
                  onClick={() => setColor(item)}
                />
              ))}
            </div>
          </div>
        </div>

        <label className="wx-new-bot-field">
          <span>{t('permission')}</span>
          <select value={permissionMode} onChange={(event) => setPermissionMode(event.target.value as BotPermissionMode)}>
            <option value="default">{t('permissionDefault')}</option>
            <option value="read-only">{t('permissionReadOnly')}</option>
            <option value="workspace-write">{t('permissionWorkspaceWrite')}</option>
            <option value="danger-full-access">{t('permissionDanger')}</option>
          </select>
        </label>

        {props.error !== null && props.error !== undefined ? (
          <p className="wx-new-bot-error">{props.error}</p>
        ) : null}
      </form>
    </Modal>
  )
}
