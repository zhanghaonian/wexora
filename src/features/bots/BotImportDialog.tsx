/**
 * 导入对话框（P3）：从 OpenClaw / Hermes / OpenBot / 通用文件夹导入 bot。
 */

import React from 'react'
import type { BotImportPlan, BotsHost } from './host'
import type { Translate } from './locales'
import { Button, Modal } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'

export interface BotImportDialogProps {
  open: boolean
  host: BotsHost
  t: Translate
  onClose: () => void
  onImported: (botId: string) => void
}

interface BridgeLike {
  pickDirectory?: (options?: { title?: string; multiSelections?: boolean }) => Promise<{ canceled: boolean; paths: string[] }>
}

function bridge(): BridgeLike {
  return (typeof window === 'undefined' ? undefined : (window as unknown as { wexora?: BridgeLike }).wexora) ?? {}
}

export function BotImportDialog(props: BotImportDialogProps): React.JSX.Element | null {
  const { open, host, t } = props
  const [path, setPath] = React.useState('')
  const [name, setName] = React.useState('')
  const [plan, setPlan] = React.useState<BotImportPlan | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  React.useEffect(() => {
    if (open) ensureBotsCss()
  }, [open])

  React.useEffect(() => {
    if (open) {
      setPath('')
      setName('')
      setPlan(null)
      setError(null)
    }
  }, [open])

  const pick = async (): Promise<void> => {
    const chosen = await bridge().pickDirectory?.({ title: '选择要导入的 bot 文件夹' })
    if (chosen === undefined || chosen.canceled || chosen.paths.length === 0) return
    setPath(chosen.paths[0]!)
    setPlan(null)
  }

  const read = async (): Promise<void> => {
    if (path.trim().length === 0) return
    setBusy(true)
    try {
      const next = await host.planImport(path.trim())
      setPlan(next)
      setName(next.name)
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const apply = async (): Promise<void> => {
    if (path.trim().length === 0) return
    setBusy(true)
    try {
      const result = await host.applyImport(path.trim(), name.trim().length > 0 ? name.trim() : undefined)
      props.onImported(result.bot.id)
      props.onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      title="导入 bot"
      closeLabel={t('close')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose}>{t('cancel')}</Button>
          <Button primary disabled={busy || plan === null} onClick={() => void apply()}>导入</Button>
        </>
      }
    >
      <div className="wx-bot-import">
        <div className="wx-bot-import-row">
          <input value={path} onChange={(event) => setPath(event.target.value)} placeholder="bot 文件夹路径" aria-label="bot 文件夹路径" />
          <Button onClick={() => void pick()}>选择</Button>
          <Button disabled={busy || path.trim().length === 0} onClick={() => void read()}>读取</Button>
        </div>
        <div className="wx-bot-import-row">
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder="新 bot 名字" aria-label="新 bot 名字" />
        </div>
        {plan !== null ? (
          <div className="wx-bot-import-plan">
            <div>SOUL：{plan.soul.length > 0 ? `${plan.soul.length} 字符` : '无'}</div>
            <div>MEMORY：{plan.memory.length > 0 ? `${plan.memory.length} 字符` : '无'}</div>
            <div>技能：{plan.skills.length} · 自动化：{plan.automations.length}（默认暂停）· 连接器：{plan.connectors.length}（需重新连接）</div>
            {plan.skipped.length > 0 ? (
              <div>
                跳过：
                {plan.skipped.map((item) => `${item.path}（${item.reason}）`).join('、')}
              </div>
            ) : null}
          </div>
        ) : null}
        {error !== null ? <p className="wx-bot-import-error">{error}</p> : null}
      </div>
    </Modal>
  )
}
