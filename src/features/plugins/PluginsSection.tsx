/**
 * 「插件」页（对齐桌面版的插件页）。
 *
 * 结构（与桌面版一致，整页一条流，没有「已安装 / 插件市场」标签页）：
 *   - 页头：标题「插件」+ 副标题「安装、启用和配置插件」+ 信息说明，
 *     右侧「刷新」与「+ 添加插件」（跳到插件市场）；
 *   - 市场源选择（dsh-market / dsh-community-market）；
 *   - 已安装插件列表（内置清单 + 本市场账本）+ Beta 插件分组。
 *
 * 视觉按 `--wx-*`（桥接框架）：卡片圆角 12、名称 14/22、说明 12/18 tertiary、
 * 右侧动作按钮 + 40×24 开关。
 */

import React, { useSyncExternalStore } from 'react'
import { marketStore, type MarketChannel } from './market/store'
import { BUILTIN_PLUGINS } from './builtin'
import { openPage } from '@/features/pages/store'
import { Button, IconTile, Switch, Tag } from './components'
import type { PluginsKey } from './locales'
import type { PluginsHost } from './injected'
import type { PluginStatus } from './market/host'
import {
  emptyInstalledState,
  installedBusyAction,
  noopInstalledSubscribe,
} from './market/installed'
import { messageOf } from './snapshot'

type PluginsTranslate = (key: PluginsKey, params?: Record<string, unknown>) => string

export interface PluginsSectionInjected {
  t: PluginsTranslate
  /** 当前 active locale（`zh` / `en`），透传给市场页。 */
  getLocale: () => string
  /** 真实安装 / 卸载 / 启停入口。 */
  host: PluginsHost
}

function statusLabel(t: PluginsTranslate, status: PluginStatus): string {
  switch (status) {
    case 'loaded':
      return t('statusLoaded')
    case 'failed':
      return t('statusFailed')
    case 'disabled':
      return t('statusDisabled')
    case 'client-only':
      return t('statusClientOnly')
    case 'missing':
      return t('statusMissing')
    default:
      return t('statusPending')
  }
}

export interface PluginsSectionProps extends Partial<PluginsSectionInjected> {
  close?: () => void
}

const PLUGINS_CSS = `
.wx-plugins-tabs{display:inline-flex;gap:2px;padding:2px;border-radius:10px;background:var(--wx-bg-layer-1)}
.wx-plugins-tab{height:28px;padding:0 14px;border:0;border-radius:8px;background:0 0;color:var(--wx-label-secondary);font-size:13px;line-height:18px;font-family:inherit;cursor:pointer}
.wx-plugins-tab[data-active="true"]{background:var(--wx-bg-layer-3);color:var(--wx-label-primary);box-shadow:var(--wx-shadow-lv1,0 1px 2px rgba(0,0,0,.08))}
.wx-plugins-card{border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-3);border-radius:12px}
.wx-plugins-row{display:flex;align-items:center;gap:12px;padding:12px 14px}
.wx-plugins-row+.wx-plugins-row{border-top:1px solid var(--wx-border-l2)}
.wx-plugins-src{display:flex;align-items:flex-start;gap:12px;padding:14px;width:100%;border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-3);border-radius:12px;text-align:left;font:inherit;color:inherit;cursor:pointer;box-sizing:border-box}
.wx-plugins-src[data-selected="true"]{border-color:var(--wx-label-primary);box-shadow:inset 0 0 0 1px var(--wx-label-primary)}
.wx-plugins-src:hover{background:var(--wx-interactive-bg-hover)}
.wx-plugins-info{display:inline-flex;align-items:center;gap:4px;color:var(--wx-label-tertiary);cursor:help}
.wx-plugins-notice{margin:0;font-size:12px;line-height:18px;color:var(--wx-error)}
`

const wrap: React.CSSProperties = {
  width: '100%',
  color: 'var(--wx-label-primary)',
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
}

const head: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 12,
  minWidth: 0,
  flexWrap: 'wrap',
}

const headText: React.CSSProperties = { minWidth: 0, flex: '1 1 240px' }

const headActions: React.CSSProperties = {
  marginLeft: 'auto',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
}

const title: React.CSSProperties = {
  margin: 0,
  fontSize: 20,
  fontWeight: 600,
  lineHeight: '28px',
  color: 'var(--wx-label-primary)',
}

const intro: React.CSSProperties = {
  margin: 0,
  fontSize: 13,
  lineHeight: '20px',
  color: 'var(--wx-label-tertiary)',
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  flexWrap: 'wrap',
}

const group: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  minWidth: 0,
}

const groupHead: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
}

const groupTitle: React.CSSProperties = {
  margin: 0,
  fontSize: 14,
  fontWeight: 600,
  lineHeight: '20px',
  color: 'var(--wx-label-primary)',
}

const groupHint: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
}

const list: React.CSSProperties = {
  margin: 0,
  padding: 0,
  listStyle: 'none',
  overflow: 'hidden',
}

const nameLine: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
}

const rowName: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 500,
  lineHeight: '22px',
  color: 'var(--wx-label-primary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const rowDesc: React.CSSProperties = {
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const rowMain: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
}

const tail: React.CSSProperties = {
  flex: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 10,
  minWidth: 0,
}

const srcGrid: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(2,minmax(0,1fr))',
  gap: 10,
}

const srcName: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  fontSize: 14,
  fontWeight: 600,
  lineHeight: '20px',
  color: 'var(--wx-label-primary)',
}

const srcDesc: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
}

const srcText: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  textAlign: 'left',
}

const srcCheck: React.CSSProperties = {
  flex: 'none',
  width: 18,
  height: 18,
  borderRadius: 999,
  background: 'var(--wx-label-primary)',
  color: 'var(--wx-label-primary-foreground)',
  fontSize: 11,
  lineHeight: '18px',
  textAlign: 'center',
}

const footnote: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
}

const noticeText: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-error)',
}

export function PluginsSection(props: PluginsSectionProps): React.ReactNode {
  const { t, host } = props
  const [showInfo, setShowInfo] = React.useState(false)
  const [showSource, setShowSource] = React.useState(true)
  const [notice, setNotice] = React.useState<string | null>(null)
  const ledger = useSyncExternalStore(
    marketStore.store.subscribe,
    marketStore.store.getSnapshot,
    marketStore.store.getSnapshot,
  )
  const installedState = useSyncExternalStore(
    host?.installed.subscribe ?? noopInstalledSubscribe,
    host?.installed.getSnapshot ?? (() => emptyInstalledState),
    host?.installed.getSnapshot ?? (() => emptyInstalledState),
  )

  React.useEffect(() => {
    void host?.refresh()
  }, [host])

  if (t === undefined || host === undefined) return null

  const installedMarket = installedState.entries

  return (
    <div style={wrap}>
      <style>{PLUGINS_CSS}</style>
      <div style={head}>
        <div style={headText}>
          <h3 style={title}>{t('pluginsTitle')}</h3>
          <p style={intro}>
            {t('pluginsIntro')}
            <span
              style={infoIcon()}
              role="button"
              tabIndex={0}
              aria-label={t('infoLabel')}
              title={t('infoDescription')}
              onClick={() => setShowInfo((v) => !v)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') setShowInfo((v) => !v)
              }}
            >
              ⓘ
            </span>
          </p>
        </div>
        <div style={headActions}>
          <Button onClick={() => marketStore.refreshCatalog()}>{t('refresh')}</Button>
          <Button primary onClick={() => openPage('plugins-market')}>
            {t('addPlugin')}
          </Button>
        </div>
      </div>
      {showInfo && <p style={groupHint}>{t('infoDescription')}</p>}
      {notice !== null && <p style={noticeText}>{notice}</p>}

      <section style={group} className="wx-plugins-group">
            <div style={groupHead}>
              <h4 style={groupTitle}>{t('marketSourceTitle')}</h4>
              <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span style={groupHint}>{t('sourceConfig')}</span>
                <Switch
                  checked={showSource}
                  onChange={setShowSource}
                  label={t('sourceConfig')}
                />
              </div>
            </div>
            <p style={groupHint}>{t('marketSourceHint')}</p>
            {showSource && (
              <div style={srcGrid}>
                <SourceCard
                  t={t}
                  channel="dsh-market"
                  selected={ledger.channel === 'dsh-market'}
                  onClick={() => marketStore.setChannel('dsh-market')}
                />
                <SourceCard
                  t={t}
                  channel="dsh-community-market"
                  selected={ledger.channel === 'dsh-community-market'}
                  onClick={() => marketStore.setChannel('dsh-community-market')}
                />
              </div>
            )}
            {ledger.channel === 'dsh-community-market' && (
              <CommunitySource t={t} value={ledger.customUrl} onSave={marketStore.setCustomUrl} />
            )}
          </section>

          <section style={group} className="wx-plugins-group">
            <div style={groupHead}>
              <h4 style={groupTitle}>{t('bundlesTitle')}</h4>
            </div>
            <ul style={list} className="wx-plugins-card">
              {BUILTIN_PLUGINS.filter((row) => row.group === 'installed').map((plugin) => (
                <PluginRow
                  key={plugin.id}
                  t={t}
                  name={plugin.name}
                  description={plugin.description}
                  glyph={plugin.glyph}
                  tint={plugin.tint}
                  beta={false}
                  action={plugin.action?.label}
                  checked={marketStore.builtinEnabled(plugin.id, plugin.enabledByDefault)}
                  onToggle={(next) => marketStore.setBuiltinEnabled(plugin.id, next)}
                  onAction={() => {
                    setNotice(t('actionUnavailable'))
                    window.setTimeout(() => setNotice(null), 4000)
                  }}
                />
              ))}
              {installedMarket.length === 0 && installedState.status !== 'loading' && (
                <li className="wx-plugins-row">
                  <div style={rowMain}>
                    <div style={rowDesc}>{t('emptyInstalled')}</div>
                  </div>
                </li>
              )}
              {installedState.status === 'loading' && installedMarket.length === 0 && (
                <li className="wx-plugins-row">
                  <div style={rowMain}>
                    <div style={rowDesc}>{t('loading')}</div>
                  </div>
                </li>
              )}
              {installedMarket.map((row) => (
                <PluginRow
                  key={row.id}
                  t={t}
                  name={row.name}
                  description={
                    row.description ??
                    ([row.version ?? '', row.sourceRef ?? ''].filter(Boolean).join(' · ') || row.id)
                  }
                  note={
                    statusLabel(t, row.status)
                    + ((row.permissions ?? []).length > 0 && !(row.permissions ?? []).includes('*')
                      ? ` · ${t('permissions')}: ${(row.permissions ?? []).join(', ')}`
                      : '')
                    + (row.integrity !== null ? ' · SHA-256 ✓' : '')
                    + (row.sandbox === true ? ' · 沙箱' : '')
                    + (row.error ? ` · ${row.error}` : '')
                  }
                  glyph={undefined}
                  tint="#7C3AED"
                  beta={false}
                  action={t('uninstall')}
                  checked={row.enabled}
                  busy={installedBusyAction(installedState, row.id) !== null}
                  onToggle={(next) => {
                    void host.setEnabled(row.id, next).catch((error: unknown) => {
                      setNotice(messageOf(error))
                      window.setTimeout(() => setNotice(null), 5000)
                    })
                  }}
                  onAction={() => {
                    void host.uninstall(row.id).catch((error: unknown) => {
                      setNotice(messageOf(error))
                      window.setTimeout(() => setNotice(null), 5000)
                    })
                  }}
                />
              ))}
            </ul>
          </section>

          <section style={group} className="wx-plugins-group">
            <div style={groupHead}>
              <h4 style={groupTitle}>{t('betaTitle')}</h4>
            </div>
            <ul style={list} className="wx-plugins-card">
              {BUILTIN_PLUGINS.filter((row) => row.group === 'beta').map((plugin) => (
                <PluginRow
                  key={plugin.id}
                  t={t}
                  name={plugin.name}
                  description={plugin.description}
                  glyph={plugin.glyph}
                  tint={plugin.tint}
                  beta
                  action={plugin.action?.label}
                  checked={marketStore.builtinEnabled(plugin.id, plugin.enabledByDefault)}
                  onToggle={(next) => marketStore.setBuiltinEnabled(plugin.id, next)}
                  onAction={() => {
                    setNotice(t('actionUnavailable'))
                    window.setTimeout(() => setNotice(null), 4000)
                  }}
                />
              ))}
            </ul>
          </section>

          <p style={footnote}>{t('builtinFootnote')}</p>
    </div>
  )
}

function infoIcon(): React.CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 16,
    height: 16,
    borderRadius: 999,
    border: '1px solid var(--wx-border-l2)',
    fontSize: 11,
    lineHeight: 1,
  }
}

function SourceCard(props: {
  t: PluginsTranslate
  channel: MarketChannel
  selected: boolean
  onClick: () => void
}): React.ReactNode {
  const { t, channel, selected, onClick } = props
  const community = channel === 'dsh-community-market'
  const name = community ? t('channelCommunityName') : t('channelMarketName')
  const desc = community ? t('channelCommunityDesc') : t('channelMarketDesc')
  return (
    <button
      type="button"
      className="wx-plugins-src"
      data-selected={selected}
      aria-pressed={selected}
      onClick={onClick}
    >
      <IconTile
        glyph={community ? '🌐' : '🛒'}
        name={name}
        size={36}
        tint={community ? '#1098AD' : '#F76707'}
      />
      <span style={srcText}>
        <span style={srcName}>
          {name}
          {community && <Tag beta>{t('channelBetaTag')}</Tag>}
        </span>
        <span style={srcDesc}>{desc}</span>
      </span>
      {selected && <span style={srcCheck} aria-hidden="true">✓</span>}
    </button>
  )
}

function CommunitySource(props: {
  t: PluginsTranslate
  value: string
  onSave: (url: string) => void
}): React.ReactNode {
  const { t, value, onSave } = props
  const [draft, setDraft] = React.useState(value)
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <input
        style={sourceInput}
        value={draft}
        placeholder={t('customUrlPlaceholder')}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onSave(draft.trim())
        }}
      />
      <Button onClick={() => onSave(draft.trim())}>{t('save')}</Button>
    </div>
  )
}

const sourceInput: React.CSSProperties = {
  height: 32,
  flex: 1,
  minWidth: 200,
  border: '1px solid var(--wx-border-l2)',
  background: 'var(--wx-bg-layer-1)',
  color: 'var(--wx-label-primary)',
  borderRadius: 8,
  padding: '0 10px',
  fontSize: 13,
  fontFamily: 'inherit',
}

function PluginRow(props: {
  t: PluginsTranslate
  name: string
  description: string
  note?: string
  glyph?: string
  tint: string
  beta: boolean
  action?: string
  checked: boolean
  busy?: boolean
  onToggle: (next: boolean) => void
  onAction: () => void
}): React.ReactNode {
  const {
    t,
    name,
    description,
    note,
    glyph,
    tint,
    beta,
    action,
    checked,
    busy = false,
    onToggle,
    onAction,
  } = props
  return (
    <li className="wx-plugins-row">
      <IconTile glyph={glyph} name={name} size={40} tint={glyph ? tint : undefined} />
      <div style={rowMain}>
        <div style={nameLine}>
          <span style={rowName} title={name}>{name}</span>
          {beta && <Tag beta>{t('statusBeta')}</Tag>}
        </div>
        <div style={rowDesc} title={description}>{description}</div>
        {note !== undefined && note.length > 0 && (
          <div style={{ ...rowDesc, color: 'var(--wx-label-dimmed)' }} title={note}>
            {busy ? `${t('processing')} · ` : ''}{note}
          </div>
        )}
      </div>
      <div style={tail}>
        {action !== undefined && (
          <Button onClick={onAction} disabled={busy}>
            {busy ? t('processing') : action}
          </Button>
        )}
        <Switch checked={checked} onChange={onToggle} label={t('enableToggle', { name })} disabled={busy} />
      </div>
    </li>
  )
}
