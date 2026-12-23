/**
 * 「插件」页（对齐桌面版的插件页）。
 *
 * 结构（与桌面版一致，整页一条流，没有「已安装 / 插件市场」标签页）：
 *   - 页头：标题「插件」+ 副标题「安装、启用和配置插件」+ 信息说明，
 *     右侧「刷新」与「+ 添加插件」（跳到插件市场）；
 *   - 市场源选择（dsh-market / dsh-community-market）+ 自定义数据源校验；
 *   - 已安装插件列表（内置清单 + 本市场账本）+ 搜索 / 状态标签 / 权限标签；
 *   - 宿主插件清单（无宿主时如实显示 unsupported）；
 *   - Beta 插件分组。
 *
 * 视觉按 `--wx-*`（桥接框架）：卡片圆角 12、名称 14/22、说明 12/18 tertiary、
 * 右侧动作按钮 + 40×24 开关。
 */

import React, { useSyncExternalStore } from 'react'
import { marketStore, type MarketChannel } from './market/store'
import { BUILTIN_PLUGINS } from './builtin'
import { openPage } from '@/features/pages/store'
import {
  Button,
  EmptyState,
  IconTile,
  LoadingState,
  Switch,
  Tag,
} from './components'
import type { PluginsKey } from './locales'
import type { PluginsHost } from './injected'
import type { PluginStatus } from './market/host'
import type { HostInventoryEntry, HostInventoryState } from './hostInventory'
import { emptyHostInventoryState } from './hostInventory'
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
  /** 真实安装 / 卸载 / 启停 / 更新 / 回滚入口。 */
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

function statusTone(status: PluginStatus): 'default' | 'success' | 'warn' | 'error' {
  switch (status) {
    case 'loaded':
      return 'success'
    case 'failed':
    case 'missing':
      return 'error'
    case 'disabled':
      return 'default'
    default:
      return 'warn'
  }
}

function phaseLabel(t: PluginsTranslate, phase: HostInventoryEntry['fiberPhase']): string {
  switch (phase) {
    case 'pending':
      return t('phasePending')
    case 'loading':
      return t('phaseLoading')
    case 'active':
      return t('phaseActive')
    case 'failed':
      return t('phaseFailed')
    case 'unloading':
      return t('phaseUnloading')
    default:
      return t('phaseNone')
  }
}

function phaseTone(phase: HostInventoryEntry['fiberPhase']): 'default' | 'success' | 'warn' | 'error' {
  switch (phase) {
    case 'active':
      return 'success'
    case 'failed':
      return 'error'
    case 'loading':
    case 'pending':
    case 'unloading':
      return 'warn'
    default:
      return 'default'
  }
}

export interface PluginsSectionProps extends Partial<PluginsSectionInjected> {
  close?: () => void
}

const PLUGINS_CSS = `
.wx-plugins-card{border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-3);border-radius:12px}
.wx-plugins-row{display:flex;align-items:center;gap:12px;padding:12px 14px}
.wx-plugins-row+.wx-plugins-row{border-top:1px solid var(--wx-border-l2)}
.wx-plugins-src{display:flex;align-items:flex-start;gap:12px;padding:14px;width:100%;border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-3);border-radius:12px;text-align:left;font:inherit;color:inherit;cursor:pointer;box-sizing:border-box}
.wx-plugins-src-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media (width<=720px){.wx-plugins-src-grid{grid-template-columns:minmax(0,1fr)}}
.wx-plugins-src[data-selected="true"]{border-color:var(--wx-label-primary);box-shadow:inset 0 0 0 1px var(--wx-label-primary)}
.wx-plugins-src:hover{background:var(--wx-interactive-bg-hover)}
.wx-plugins-src:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:2px}
.wx-plugins-info{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:999px;border:1px solid var(--wx-border-l2);color:var(--wx-label-tertiary);cursor:help;font-size:11px;line-height:1}
.wx-plugins-info:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:2px}
.wx-plugins-notice{margin:0;font-size:12px;line-height:18px;color:var(--wx-error);position:sticky;top:0;z-index:6;padding:6px 8px;border-radius:8px;background:color-mix(in srgb,var(--wx-error) 10%,transparent);backdrop-filter:blur(6px)}
.wx-plugins-search{position:relative;flex:1;min-width:180px;display:flex;align-items:center}
.wx-plugins-search input{width:100%;box-sizing:border-box;height:32px;border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);color:var(--wx-label-primary);border-radius:8px;padding:0 10px 0 28px;font-size:13px;font-family:inherit}
.wx-plugins-search span{position:absolute;left:9px;color:var(--wx-label-tertiary);font-size:12px;pointer-events:none}
.wx-plugins-perms{display:flex;gap:4px;flex-wrap:wrap;margin-top:2px}
.wx-plugins-inv{display:flex;flex-direction:column;gap:8px}
@media (width<=720px){.wx-plugins-row{align-items:flex-start;flex-wrap:wrap}.wx-plugins-row>div:last-child{margin-left:auto}}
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
  flexWrap: 'wrap',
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
  flexWrap: 'wrap',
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

export function PluginsSection(props: PluginsSectionProps): React.ReactNode {
  const { t, host } = props
  const [showInfo, setShowInfo] = React.useState(false)
  const [showSource, setShowSource] = React.useState(true)
  const [showInventory, setShowInventory] = React.useState(true)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState('')
  const [refreshing, setRefreshing] = React.useState(false)
  const [patchWarnings, setPatchWarnings] = React.useState<string[]>([])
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
  const inventoryState = useSyncExternalStore(
    host?.inventory.subscribe ?? noopInstalledSubscribe,
    host?.inventory.getSnapshot ?? (() => emptyHostInventoryState),
    host?.inventory.getSnapshot ?? (() => emptyHostInventoryState),
  )

  const loadPatchWarnings = React.useCallback(() => {
    if (host === undefined) return
    void host.patchWarnings().then(
      (warnings) => setPatchWarnings(warnings),
      () => setPatchWarnings([]),
    )
  }, [host])

  React.useEffect(() => {
    void host?.refresh()
    void host?.refreshInventory()
    loadPatchWarnings()
  }, [host, loadPatchWarnings])

  // 提示条自动消失；错误停留久一点。
  React.useEffect(() => {
    if (notice === null) return undefined
    const timer = window.setTimeout(() => setNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  if (t === undefined || host === undefined) return null

  const installedMarket = installedState.entries
  const needle = query.trim().toLowerCase()
  const installedVisible = installedMarket.filter((row) => {
    if (needle.length === 0) return true
    const haystack = [
      row.name,
      row.description ?? '',
      row.version ?? '',
      row.sourceRef ?? '',
      ...(row.permissions ?? []),
    ]
      .join('\n')
      .toLowerCase()
    return haystack.includes(needle)
  })

  const refresh = (): void => {
    setRefreshing(true)
    // 同时通知市场页重新拉目录（它订阅 catalogVersion）。
    marketStore.refreshCatalog()
    void host.refresh().then(
      () => {
        setRefreshing(false)
        loadPatchWarnings()
        // installedStore.refresh 内部会吞掉错误并写 status=error，promise 仍 resolve；
        // 这里按最终状态判断，避免失败也提示「已刷新」。
        const snapshot = host.installed.getSnapshot()
        if (snapshot.status === 'error') {
          setNotice(snapshot.error ?? t('refreshFailed'))
        } else {
          setNotice(t('refreshSucceeded'))
        }
      },
      (error: unknown) => {
        setRefreshing(false)
        setNotice(messageOf(error))
      },
    )
  }

  const report = (error: unknown): void => setNotice(messageOf(error))

  return (
    <div style={wrap}>
      <style>{PLUGINS_CSS}</style>
      <div style={head}>
        <div style={headText}>
          <h3 style={title}>{t('pluginsTitle')}</h3>
          <p style={intro}>
            {t('pluginsIntro')}
            <span
              className="wx-plugins-info"
              role="button"
              tabIndex={0}
              aria-label={t('infoLabel')}
              aria-expanded={showInfo}
              title={t('infoDescription')}
              onClick={() => setShowInfo((v) => !v)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setShowInfo((v) => !v)
                }
              }}
            >
              ⓘ
            </span>
          </p>
        </div>
        <div style={headActions}>
          <Button loading={refreshing} onClick={refresh}>
            {t('refresh')}
          </Button>
          <Button primary onClick={() => openPage('plugins-market')}>
            {t('addPlugin')}
          </Button>
        </div>
      </div>
      {showInfo && <p style={groupHint}>{t('infoDescription')}</p>}
      {notice !== null && (
        <p className="wx-plugins-notice" role="alert">
          {notice}
        </p>
      )}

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
          <div className="wx-plugins-src-grid">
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

      {patchWarnings.length > 0 && (
        <section style={group} className="wx-plugins-group">
          <div style={groupHead}>
            <h4 style={groupTitle}>{t('patchWarnings')}</h4>
            <Tag tone="warn">{patchWarnings.length}</Tag>
          </div>
          <p style={groupHint}>{t('patchWarningsHint')}</p>
          <ul style={{ ...list, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {patchWarnings.map((warning, index) => (
              <li key={`${warning}-${index}`} style={{ ...rowDesc, whiteSpace: 'normal' }}>
                {warning}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section style={group} className="wx-plugins-group">
        <div style={groupHead}>
          <h4 style={groupTitle}>{t('bundlesTitle')}</h4>
          {installedMarket.length > 0 && (
            <span style={groupHint}>
              {t('resultCount', { shown: String(installedVisible.length), total: String(installedMarket.length) })}
            </span>
          )}
          <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="wx-plugins-search">
              <span aria-hidden="true">🔍</span>
              <input
                type="search"
                value={query}
                placeholder={t('searchInstalled')}
                aria-label={t('searchInstalled')}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <Button loading={refreshing} onClick={refresh} ariaLabel={t('refreshInstalled')}>
              {t('refresh')}
            </Button>
          </div>
        </div>

        {installedState.status === 'error' && (
          <EmptyState
            tone="error"
            icon="⚠️"
            title={t('loadFailed')}
            description={installedState.error ?? undefined}
            action={<Button onClick={refresh}>{t('retryLoad')}</Button>}
          />
        )}
        {(installedState.status === 'loading' || installedState.status === 'idle') &&
          installedMarket.length === 0 && <LoadingState label={t('loading')} />}
        {installedState.status === 'ready' && installedMarket.length === 0 && (
          <EmptyState icon="📦" title={t('emptyInstalled')} description={t('emptyInstalledHint')} />
        )}
        {installedMarket.length > 0 && installedVisible.length === 0 && (
          <EmptyState icon="🔍" title={t('emptySearch')} />
        )}

        {installedVisible.length > 0 && (
          <ul style={list} className="wx-plugins-card">
            {installedVisible.map((row) => (
              <PluginRow
                key={row.id}
                t={t}
                name={row.name}
                description={
                  row.description ??
                  ([row.version ?? '', row.sourceRef ?? ''].filter(Boolean).join(' · ') || row.id)
                }
                status={row.status}
                permissions={row.permissions ?? []}
                version={row.version}
                sourceRef={row.sourceRef}
                note={row.error ?? undefined}
                glyph={undefined}
                tint="#7C3AED"
                beta={false}
                action={t('uninstall')}
                checked={row.enabled}
                busy={installedBusyAction(installedState, row.id) !== null}
                onToggle={(next) => {
                  void host.setEnabled(row.id, next).catch(report)
                }}
                onAction={() => {
                  void host.uninstall(row.id).catch(report)
                }}
              />
            ))}
          </ul>
        )}
      </section>

      {showInventory && (
        <InventorySection
          t={t}
          state={inventoryState}
          onRefresh={() => void host.refreshInventory()}
          onCollapse={() => setShowInventory(false)}
        />
      )}
      {!showInventory && (
        <div style={groupHead}>
          <h4 style={groupTitle}>{t('hostInventoryTitle')}</h4>
          <div style={{ marginLeft: 'auto' }}>
            <Button onClick={() => setShowInventory(true)}>{t('showMore')}</Button>
          </div>
        </div>
      )}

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
              onAction={() => setNotice(t('actionUnavailable'))}
            />
          ))}
        </ul>
      </section>

      <p style={footnote}>{t('builtinFootnote')}</p>
    </div>
  )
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
  const [error, setError] = React.useState<string | null>(null)
  // 主进程异步水合账本后 value 可能变化；同步到输入框，但不要打断正在输入的用户。
  React.useEffect(() => {
    setDraft(value)
  }, [value])

  const save = (): void => {
    const next = draft.trim()
    if (next.length > 0 && !/^https?:\/\//i.test(next)) {
      setError(t('customUrlInvalid'))
      return
    }
    setError(null)
    onSave(next)
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <input
          style={sourceInput}
          value={draft}
          placeholder={t('customUrlPlaceholder')}
          aria-label={t('customUrlLabel')}
          aria-invalid={error !== null}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') save()
          }}
        />
        <Button primary onClick={save}>{t('save')}</Button>
        {value.length > 0 && (
          <Button
            onClick={() => {
              setDraft('')
              setError(null)
              onSave('')
            }}
          >
            {t('resetDefault')}
          </Button>
        )}
      </div>
      {error !== null && <p style={noticeText}>{error}</p>}
    </div>
  )
}

function InventorySection(props: {
  t: PluginsTranslate
  state: HostInventoryState
  onRefresh: () => void
  onCollapse: () => void
}): React.ReactNode {
  const { t, state, onRefresh, onCollapse } = props
  return (
    <section style={group} className="wx-plugins-group">
      <div style={groupHead}>
        <h4 style={groupTitle}>{t('hostInventoryTitle')}</h4>
        {state.status === 'ready' && (
          <span style={groupHint}>
            {t('hostInventoryEntries', { count: String(state.entries.length) })}
          </span>
        )}
        <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Button loading={state.status === 'loading'} onClick={onRefresh}>
            {t('hostInventoryRefresh')}
          </Button>
          <Button onClick={onCollapse}>{t('showLess')}</Button>
        </div>
      </div>
      <p style={groupHint}>{t('hostInventoryHint')}</p>
      <div className="wx-plugins-inv">
        {state.status === 'unsupported' && (
          <EmptyState icon="🔌" title={t('hostInventoryUnsupported')} />
        )}
        {state.status === 'loading' && <LoadingState label={t('loading')} />}
        {state.status === 'error' && (
          <EmptyState
            tone="error"
            icon="⚠️"
            title={t('loadFailed')}
            description={state.error ?? undefined}
            action={<Button onClick={onRefresh}>{t('retryLoad')}</Button>}
          />
        )}
        {state.status === 'ready' && state.entries.length === 0 && (
          <EmptyState icon="📦" title={t('hostInventoryEmpty')} />
        )}
        {state.entries.length > 0 && (
          <ul style={list} className="wx-plugins-card">
            {state.entries.map((entry) => (
              <li key={entry.entryId} className="wx-plugins-row">
                <IconTile
                  glyph={entry.enabled ? '🟢' : '⚪'}
                  name={entry.moduleName}
                  size={32}
                  tint={entry.enabled ? '#1098AD' : '#868E96'}
                />
                <div style={rowMain}>
                  <div style={nameLine}>
                    <span style={rowName} title={entry.moduleName}>{entry.moduleName}</span>
                    <Tag tone={entry.enabled ? 'success' : 'default'}>
                      {entry.enabled ? t('enabledLabel') : t('disabledLabel')}
                    </Tag>
                    <Tag tone={phaseTone(entry.fiberPhase)}>
                      {phaseLabel(t, entry.fiberPhase)}
                    </Tag>
                  </div>
                  <div style={rowDesc}>
                    {t('entryLabel')}: {entry.entryId}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

function PluginRow(props: {
  t: PluginsTranslate
  name: string
  description: string
  note?: string
  glyph?: string
  tint: string
  beta: boolean
  status?: PluginStatus
  permissions?: string[]
  version?: string | null
  sourceRef?: string | null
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
    status,
    permissions,
    version,
    sourceRef,
    action,
    checked,
    busy = false,
    onToggle,
    onAction,
  } = props
  const shownPermissions =
    permissions === undefined || permissions.length === 0
      ? []
      : permissions.includes('*')
        ? ['*']
        : permissions.slice(0, 4)
  const extraPermissions =
    permissions === undefined || permissions.includes('*')
      ? 0
      : Math.max(0, permissions.length - shownPermissions.length)
  const tooltip = [description, sourceRef ?? ''].filter((part) => part.length > 0).join(' · ')

  return (
    <li className="wx-plugins-row">
      <IconTile glyph={glyph} name={name} size={40} tint={glyph ? tint : undefined} />
      <div style={rowMain}>
        <div style={nameLine}>
          <span style={rowName} title={name}>{name}</span>
          {beta && <Tag beta>{t('statusBeta')}</Tag>}
          {status !== undefined && (
            <Tag tone={statusTone(status)}>{statusLabel(t, status)}</Tag>
          )}
          {version !== null && version !== undefined && version.length > 0 && (
            <Tag>{`v${version}`}</Tag>
          )}
        </div>
        <div style={rowDesc} title={tooltip}>{description}</div>
        {shownPermissions.length > 0 && (
          <div className="wx-plugins-perms">
            {shownPermissions.map((permission) => (
              <Tag key={permission}>{permission}</Tag>
            ))}
            {extraPermissions > 0 && <Tag>+{extraPermissions}</Tag>}
          </div>
        )}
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
        <Switch
          checked={checked}
          onChange={onToggle}
          label={t('enableToggle', { name })}
          disabled={busy}
        />
      </div>
    </li>
  )
}
