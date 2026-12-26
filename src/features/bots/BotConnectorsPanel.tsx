/**
 * 连接器面板（P2）：webhook / Telegram / Feishu / GitHub 的添加、测试、启停、删除。
 */

import { useT } from '../i18n-bridge'
import { BOTS_NS , Translate } from './locales'
import React from 'react'
import type { BotConnector, BotConnectorKind, BotsHost } from './host'
import { Button, Tag } from '@/features/plugins/components'
import { ensureBotsCss } from './styles'

export interface BotConnectorsPanelProps {
  botId: string
  host: BotsHost
  t: Translate
}

// 后端 `botConnectors` 目前只实现这四种适配器；其余服务会返回
// "connector ... is not supported yet"，所以这里不列出。
const SERVICES: BotConnectorKind[] = ['webhook', 'telegram', 'feishu', 'github']

export function BotConnectorsPanel(props: BotConnectorsPanelProps): React.JSX.Element {
  const tUi = useT(BOTS_NS);
  const { botId, host, t } = props
  const [rows, setRows] = React.useState<BotConnector[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [service, setService] = React.useState<BotConnectorKind>('webhook')
  const [name, setName] = React.useState('')
  const [path, setPath] = React.useState('/hook')
  const [callbackUrl, setCallbackUrl] = React.useState('')
  const [webhookUrl, setWebhookUrl] = React.useState('')
  const [repo, setRepo] = React.useState('')
  const [credential, setCredential] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [testResults, setTestResults] = React.useState<Record<string, { ok: boolean; detail: string }>>({})
  React.useEffect(() => {
    ensureBotsCss()
  }, [])

  const refresh = React.useCallback(async () => {
    try {
      setRows(await host.listConnectors(botId))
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

  const config = (): Record<string, unknown> => {
    if (service === 'webhook') {
      return { path, ...(callbackUrl.trim().length > 0 ? { callbackUrl: callbackUrl.trim() } : {}) }
    }
    if (service === 'feishu') return { webhookUrl: webhookUrl.trim() }
    if (service === 'github') return { repo: repo.trim() }
    return {}
  }

  const needsCredential = service === 'webhook' || service === 'telegram' || service === 'feishu'
  const canAdd =
    (service !== 'webhook' || path.trim().length > 0) &&
    (service !== 'feishu' || webhookUrl.trim().length > 0) &&
    (!needsCredential || credential.trim().length > 0)

  const add = async (): Promise<void> => {
    setBusy(true)
    try {
      await host.addConnector({
        botId,
        service,
        name: name.trim().length > 0 ? name.trim() : service,
        config: config(),
        ...(credential.trim().length > 0 ? { credential: credential.trim() } : {}),
      })
      setName('')
      setCredential('')
      setNotice(null)
      await refresh()
    } catch (reason) {
      guard(reason)
    } finally {
      setBusy(false)
    }
  }

  const test = async (connector: BotConnector): Promise<void> => {
    try {
      const result = await host.testConnector(connector.id)
      setTestResults((prev) => ({ ...prev, [connector.id]: result }))
      setError(result.ok ? null : result.detail)
      setNotice(result.ok ? `${t('testOk')} · ${result.detail}` : null)
    } catch (reason) {
      guard(reason)
    }
  }

  const toggle = async (connector: BotConnector): Promise<void> => {
    try {
      await host.updateConnector(connector.id, { enabled: !connector.enabled })
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  const remove = async (connector: BotConnector): Promise<void> => {
    try {
      await host.removeConnector(connector.id)
      await refresh()
    } catch (reason) {
      guard(reason)
    }
  }

  const inbound = React.useCallback(async (connector: BotConnector): Promise<string> => {
    try {
      const target = await host.connectorPath(connector.id)
      return `${location.origin}${target}`
    } catch {
      return ''
    }
  }, [host])

  return (
    <div className="wx-bot-panel">
      <section className="wx-bot-panel-card">
        <div className="wx-bot-panel-head">
          <h4 className="wx-bot-panel-title">{t('newConnector')}</h4>
          <p className="wx-bot-panel-hint">{t('noConnectorsHint')}</p>
        </div>
        <div className="wx-bot-panel-form">
          <select value={service} onChange={(event) => setService(event.target.value as BotConnectorKind)} aria-label={t('service')}>
            {SERVICES.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder={t('connectorName')} aria-label={t('connectorName')} />
          {service === 'webhook' ? (
            <>
              <input value={path} onChange={(event) => setPath(event.target.value)} placeholder="/hook" aria-label="path" />
              <input value={callbackUrl} onChange={(event) => setCallbackUrl(event.target.value)} placeholder={tUi('callbackUrlOptional')} aria-label="callback URL" />
            </>
          ) : null}
          {service === 'feishu' ? (
            <input value={webhookUrl} onChange={(event) => setWebhookUrl(event.target.value)} placeholder={tUi('feishuCustomBotWebhookUrl')} aria-label="webhook URL" />
          ) : null}
          {service === 'github' ? (
            <input value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="owner/repo" aria-label="owner/repo" />
          ) : null}
          <input value={credential} onChange={(event) => setCredential(event.target.value)} placeholder={needsCredential ? `${t('credential')} *` : t('credential')} type="password" aria-label={t('credential')} />
          <div className="wx-bot-panel-form-foot">
            <Button primary disabled={busy || !canAdd} onClick={() => void add()}>{t('add')}</Button>
          </div>
        </div>
      </section>

      {error !== null ? <p className="wx-bot-panel-error">{error}</p> : null}
      {notice !== null ? <p className="wx-bot-panel-notice">{notice}</p> : null}
      {rows.length === 0 ? <div className="wx-bot-panel-empty">{t('noConnectors')}</div> : null}

      {rows.map((connector) => (
        <section key={connector.id} className="wx-bot-panel-row">
          <div className="wx-bot-panel-main">
            <div className="wx-bot-panel-title-line">
              <strong className="wx-bot-panel-name">{connector.name}</strong>
              <Tag>{connector.service}</Tag>
              <span className="wx-bot-panel-status" data-status={connector.status}>
                <Tag>{connector.status}</Tag>
              </span>
            </div>
            {connector.howToAsk !== undefined ? (
              <span className="wx-bot-panel-meta">{t('howToAsk')}：{connector.howToAsk}</span>
            ) : null}
            {connector.service === 'webhook' || connector.service === 'feishu' ? (
              <InboundUrl connector={connector} inbound={inbound} t={t} />
            ) : null}
            {testResults[connector.id] !== undefined ? (
              <span
                className={testResults[connector.id]!.ok ? 'wx-bot-panel-notice' : 'wx-bot-panel-error'}
              >
                {testResults[connector.id]!.ok ? t('testOk') : t('testFailed')} · {testResults[connector.id]!.detail}
              </span>
            ) : null}
          </div>
          <div className="wx-bot-panel-actions">
            <Button onClick={() => void test(connector)}>{t('test')}</Button>
            <Button onClick={() => void toggle(connector)}>
              {connector.enabled ? t('pause') : t('resume')}
            </Button>
            <Button onClick={() => void remove(connector)}>{t('remove')}</Button>
          </div>
        </section>
      ))}
    </div>
  )
}

function InboundUrl(props: {
  connector: BotConnector
  inbound: (connector: BotConnector) => Promise<string>
  t: Translate
}): React.JSX.Element | null {
  const [url, setUrl] = React.useState('')
  const { inbound, connector } = props
  React.useEffect(() => {
    let alive = true
    void inbound(connector).then((value) => {
      if (alive) setUrl(value)
    })
    return () => {
      alive = false
    }
  }, [connector, inbound])
  if (url.length === 0) return null
  return <code className="wx-bot-panel-code">{props.t('inboundUrl')}：{url}</code>
}
