/**
 * 「插件市场」页（对齐桌面版的插件市场页）。
 *
 * 结构：
 *   - 标题「插件市场」+ 说明 + 右侧数据版本 / 更新目录 / 申请收录；
 *   - 「发现 / 主题 / 收藏 / 已安装」标签页；
 *   - 搜索 + AI 搜索开关 + 筛选 + 分类 pills（带数量）；
 *   - 发现：最近收录横滑 + 「让 AI 猜你喜欢什么插件」推荐网格；
 *   - 主题：按分类分组的网格；收藏 / 已安装：账本视图；
 *   - 条目详情弹层。
 *
 * 数据源见 `market/sources.ts`：dsh-market 走内置快照（可在线更新），
 * dsh-community-market 走自定义 URL。卡片字段（下载量 / star / 版本 / 作者 /
 * 能力 / 截图）全部来自目录条目，不做编造。
 */

import React, { useSyncExternalStore } from 'react'
import {
  capabilityLabels,
  categoryLabel,
  countByCategory,
  formatCount,
  matchesMarketPlugin,
  orderedCategoryIds,
  pickMarketText,
  recommendedPlugins,
  recentPlugins,
  type MarketCatalog,
  type MarketPlugin,
} from './market/catalog'
import { loadMarketCatalog, type MarketSourceId } from './market/sources'
import { marketStore, type MarketChannel } from './market/store'
import {
  installRequestForPlugin,
  installedEntryMatches,
  type InstalledPluginEntry,
} from './market/host'
import type { PluginsHost } from './injected'
import {
  emptyInstalledState,
  installedBusyAction,
  noopInstalledSubscribe,
  type InstalledBusyAction,
  type InstalledState,
} from './market/installed'
import { messageOf } from './snapshot'
import { Button, IconTile, Modal, Switch, Tag } from './components'
import type { PluginsKey } from './locales'

type PluginsTranslate = (key: PluginsKey, params?: Record<string, unknown>) => string

export interface MarketSectionInjected {
  t: PluginsTranslate
  /** 当前 active locale（`zh` / `en`），用于选描述文案。 */
  getLocale: () => string
  /** 真实安装 / 卸载 / 启停入口。 */
  host: PluginsHost
}

export interface MarketSectionProps extends Partial<MarketSectionInjected> {
  close?: () => void
}

type Tab = 'discover' | 'theme' | 'favorites' | 'installed'

interface MarketState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  catalog: MarketCatalog | null
  error: string | null
  query: string
  category: string
  tab: Tab
  online: boolean
  detail: MarketPlugin | null
  showAllCategories: boolean
}

const MARKET_CSS = `
.wx-market-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:0;padding:0;list-style:none}
@media (width<=1120px){.wx-market-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (width<=720px){.wx-market-grid{grid-template-columns:minmax(0,1fr)}}
.wx-market-card{border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-3);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px;min-width:0;box-sizing:border-box}
.wx-market-card:hover{border-color:var(--wx-label-dimmed)}
.wx-market-desc{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-secondary);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.wx-market-tags{display:flex;gap:6px;flex-wrap:wrap}
.wx-market-shot{display:flex;gap:8px;overflow-x:auto;padding-bottom:2px}
.wx-market-shot img{flex:none;width:150px;height:96px;object-fit:cover;border-radius:8px;border:1px solid var(--wx-border-l2);display:block}
.wx-market-hscroll{display:flex;gap:12px;overflow-x:auto;padding:0 0 6px;margin:0;list-style:none}
.wx-market-hscroll>li{flex:0 0 300px;min-width:0}
.wx-market-tabs{display:flex;align-items:center;gap:2px;border-bottom:1px solid var(--wx-border-l2);flex-wrap:wrap}
.wx-market-tab{height:34px;padding:0 12px;border:0;border-bottom:2px solid transparent;background:0 0;color:var(--wx-label-secondary);font-size:13px;line-height:20px;font-family:inherit;cursor:pointer}
.wx-market-tab[data-active="true"]{color:var(--wx-label-primary);border-bottom-color:var(--wx-label-primary);font-weight:500}
.wx-market-chips{display:flex;gap:8px;flex-wrap:wrap}
.wx-market-chip{height:28px;padding:0 10px;border:1px solid var(--wx-border-l2);background:0 0;color:var(--wx-label-secondary);border-radius:999px;font-size:12px;line-height:18px;font-family:inherit;cursor:pointer;white-space:nowrap}
.wx-market-chip[data-active="true"]{background:var(--wx-bg-layer-1);color:var(--wx-label-primary);border-color:var(--wx-border-l3);font-weight:500}
.wx-market-row{display:flex;align-items:center;gap:12px;padding:12px 14px}
.wx-market-row+.wx-market-row{border-top:1px solid var(--wx-border-l2)}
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

const title: React.CSSProperties = {
  margin: 0,
  fontSize: 20,
  fontWeight: 600,
  lineHeight: '28px',
  color: 'var(--wx-label-primary)',
}

const tagline: React.CSSProperties = {
  margin: 0,
  fontSize: 13,
  lineHeight: '20px',
  color: 'var(--wx-label-tertiary)',
}

const headEnd: React.CSSProperties = {
  marginLeft: 'auto',
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  flexWrap: 'wrap',
}

const version: React.CSSProperties = {
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
  fontVariantNumeric: 'tabular-nums',
}

const controls: React.CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 8,
  alignItems: 'center',
}

const searchWrap: React.CSSProperties = {
  position: 'relative',
  flex: 1,
  minWidth: 200,
  display: 'flex',
  alignItems: 'center',
}

const searchIcon: React.CSSProperties = {
  position: 'absolute',
  left: 10,
  color: 'var(--wx-label-tertiary)',
  fontSize: 13,
  pointerEvents: 'none',
}

const search: React.CSSProperties = {
  width: '100%',
  boxSizing: 'border-box',
  height: 34,
  border: '1px solid var(--wx-border-l2)',
  background: 'var(--wx-bg-layer-1)',
  color: 'var(--wx-label-primary)',
  borderRadius: 8,
  padding: '0 10px 0 30px',
  fontSize: 13,
  fontFamily: 'inherit',
}

const note: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
}

const sectionHead: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  minWidth: 0,
}

const sectionTitle: React.CSSProperties = {
  margin: 0,
  fontSize: 14,
  fontWeight: 600,
  lineHeight: '20px',
  color: 'var(--wx-label-primary)',
}

const cardHead: React.CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 10,
  minWidth: 0,
}

const cardMain: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
}

const cardName: React.CSSProperties = {
  fontSize: 14,
  fontWeight: 600,
  lineHeight: '20px',
  color: 'var(--wx-label-primary)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const cardMeta: React.CSSProperties = {
  fontSize: 11,
  lineHeight: '16px',
  color: 'var(--wx-label-tertiary)',
  fontVariantNumeric: 'tabular-nums',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const empty: React.CSSProperties = {
  margin: 0,
  padding: '24px 0',
  textAlign: 'center',
  fontSize: 13,
  lineHeight: '20px',
  color: 'var(--wx-label-tertiary)',
}

const errorText: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-error)',
}

const code: React.CSSProperties = {
  display: 'block',
  border: '1px solid var(--wx-border-l2)',
  background: 'var(--wx-bg-layer-1)',
  borderRadius: 6,
  padding: '6px 8px',
  fontSize: 12,
  lineHeight: '18px',
  fontFamily: 'var(--wx-font-mono)',
  color: 'var(--wx-label-primary)',
  overflowWrap: 'anywhere',
}

export function MarketSection(props: MarketSectionProps): React.ReactNode {
  const { t, getLocale, host } = props
  const [state, setState] = React.useState<MarketState>({
    status: 'idle',
    catalog: null,
    error: null,
    query: '',
    category: '',
    tab: 'discover',
    online: false,
    detail: null,
    showAllCategories: false,
  })
  const [reloadKey, setReloadKey] = React.useState(0)
  const [installError, setInstallError] = React.useState<string | null>(null)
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
  // 「插件」页的刷新按钮走这条信号，让市场页也重新拉一次目录。
  const catalogVersion = useSyncExternalStore(
    marketStore.subscribeCatalog,
    marketStore.getCatalogVersion,
    marketStore.getCatalogVersion,
  )

  const needsCustomUrl =
    ledger.channel === 'dsh-community-market' && ledger.customUrl.trim().length === 0

  React.useEffect(() => {
    if (needsCustomUrl) {
      setState((prev) => ({ ...prev, status: 'ready', catalog: null, error: null }))
      return undefined
    }
    let alive = true
    const sourceId: MarketSourceId =
      ledger.channel === 'dsh-market' ? (state.online ? 'official' : 'snapshot') : 'custom'
    setState((prev) => ({ ...prev, status: 'loading', error: null }))
    loadMarketCatalog(sourceId, ledger.customUrl || undefined).then(
      (loaded) => {
        if (!alive) return
        setState((prev) => ({ ...prev, status: 'ready', catalog: loaded.catalog, error: null }))
      },
      (error: unknown) => {
        if (!alive) return
        const message = error instanceof Error ? error.message : String(error)
        setState((prev) => {
          // 在线更新失败时不要毁掉可用页面：已有列表就保留，否则回退到内置快照。
          if (sourceId === 'official' && prev.catalog !== null) {
            return { ...prev, status: 'ready', error: null }
          }
          if (sourceId === 'official') {
            return { ...prev, online: false }
          }
          return { ...prev, status: 'error', error: message }
        })
      },
    )
    return () => {
      alive = false
    }
  }, [ledger.channel, ledger.customUrl, state.online, reloadKey, catalogVersion, needsCustomUrl])

  React.useEffect(() => {
    void host?.refresh()
  }, [host])

  if (t === undefined || getLocale === undefined || host === undefined) return null

  const locale = getLocale()
  const detail = state.detail
  const catalog = state.catalog
  const plugins = catalog?.data.plugins ?? []
  const categories = catalog?.data.categories ?? {}
  const counts = countByCategory(plugins)
  const visible = plugins.filter((plugin) => {
    if (state.category.length > 0 && !plugin.category.includes(state.category)) return false
    return matchesMarketPlugin(plugin, state.query, categories, locale)
  })
  const recommended = recommendedPlugins(visible, 12)
  const recent = recentPlugins(plugins, 8)
  const installedEntries = installedState.entries
  /** 已安装条目（目录里能匹配到的补上图标 / 描述）。 */
  const installedPlugins = installedEntries.map((row) => {
    const match = plugins.find((plugin) => plugin.name === row.name)
    return { entry: row, plugin: match }
  })
  const favoritePlugins = ledger.favorites
    .map((name) => plugins.find((plugin) => plugin.name === name))
    .filter((row): row is MarketPlugin => row !== undefined)
  const themeGroups = orderedCategoryIds(categories)
    .map((id) => ({ id, items: visible.filter((plugin) => plugin.category.includes(id)) }))
    .filter((group) => group.items.length > 0)

  return (
    <div style={wrap}>
      <style>{MARKET_CSS}</style>

      <div style={head}>
        <div style={{ minWidth: 0 }}>
          <h3 style={title}>{t('marketTitle')}</h3>
          <p style={tagline}>{t('marketTagline')}</p>
        </div>
        <div style={headEnd}>
          {catalog !== null && (
            <span style={version}>
              {t('marketVersion', {
                at: catalog.data.updated || catalog.capturedAt?.slice(0, 10) || '—',
                count: formatCount(catalog.data.count),
              })}
            </span>
          )}
          <Button
            onClick={() => {
              setState((prev) => ({ ...prev, online: true }))
              setReloadKey((n) => n + 1)
            }}
          >
            {t('refresh')}
          </Button>
          <a
            style={{ fontSize: 13, color: 'var(--wx-state-business-primary)', textDecoration: 'none' }}
            href="https://awesome-dsh-plugin.com/"
            target="_blank"
            rel="noreferrer"
          >
            {t('submitPlugin')}
          </a>
        </div>
      </div>

      <div className="wx-market-tabs" role="tablist">
        {(
          [
            ['discover', t('discoverTab')],
            ['theme', t('themeTab')],
            ['favorites', t('favoritesTab')],
            ['installed', t('installedTab')],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            className="wx-market-tab"
            data-active={state.tab === id}
            onClick={() => setState((prev) => ({ ...prev, tab: id }))}
          >
            {label}
          </button>
        ))}
        <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <span style={note}>{t('aiSearch')}</span>
          <Switch checked={ledger.aiSearch} onChange={marketStore.setAiSearch} label={t('aiSearch')} />
          <Button onClick={() => setState((prev) => ({ ...prev, showAllCategories: true }))}>
            {t('moreCategories')}
          </Button>
        </div>
      </div>

      <div style={controls}>
        <div style={searchWrap}>
          <span style={searchIcon} aria-hidden="true">🔍</span>
          <input
            style={search}
            value={state.query}
            placeholder={ledger.aiSearch ? t('aiSearchHint') : t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            onChange={(event) => setState((prev) => ({ ...prev, query: event.target.value }))}
          />
        </div>
        <Button onClick={() => setState((prev) => ({ ...prev, showAllCategories: true }))}>
          {t('filter')}
        </Button>
      </div>

      {state.tab !== 'installed' && (
        <div className="wx-market-chips" role="group" aria-label={t('allCategories')}>
          <button
            type="button"
            className="wx-market-chip"
            data-active={state.category === ''}
            onClick={() => setState((prev) => ({ ...prev, category: '' }))}
          >
            {t('allCategories')} ({formatCount(plugins.length)})
          </button>
          {orderedCategoryIds(categories)
            .filter((id) => (counts[id] ?? 0) > 0)
            .map((id) => (
              <button
                key={id}
                type="button"
                className="wx-market-chip"
                data-active={state.category === id}
                onClick={() =>
                  setState((prev) => ({ ...prev, category: prev.category === id ? '' : id }))
                }
              >
                {categoryLabel(id, categories, locale)} ({formatCount(counts[id] ?? 0)})
              </button>
            ))}
        </div>
      )}

      <CatalogNote state={state} channel={ledger.channel} t={t} />

      {state.status === 'loading' && <p style={note}>{t('loading')}</p>}
      {state.status === 'error' && (
        <div style={controls}>
          <p style={errorText}>
            {t('loadFailed')}: {state.error}
          </p>
          <Button onClick={() => setReloadKey((n) => n + 1)}>{t('retry')}</Button>
        </div>
      )}
      {needsCustomUrl && catalog === null && state.status !== 'error' && (
        <p style={empty}>{t('needCustomUrl')}</p>
      )}

      {catalog !== null && state.status === 'ready' && (
        <>
          {state.tab === 'discover' && (
            <>
              {!ledger.hiddenRecent && recent.length > 0 && (
                <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={sectionHead}>
                    <h4 style={sectionTitle}>{t('recentTitle')}</h4>
                    <div style={{ marginLeft: 'auto' }}>
                      <Button onClick={() => marketStore.setHiddenRecent(true)}>{t('hideRecent')}</Button>
                    </div>
                  </div>
                  <ul className="wx-market-hscroll">
                    {recent.map((plugin) => (
                      <MarketCard
                        key={plugin.name}
                        plugin={plugin}
                        catalog={catalog}
                        locale={locale}
                        t={t}
                        host={host}
                        installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                        busyAction={busyActionFor(
                          installedState,
                          plugin,
                          installedEntries.find((row) => installedEntryMatches(row, plugin)),
                        )}
                        onActionError={setInstallError}
                        onOpen={() => setState((prev) => ({ ...prev, detail: plugin }))}
                      />
                    ))}
                  </ul>
                </section>
              )}

              <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={sectionHead}>
                  <h4 style={sectionTitle}>{t('recommendTitle')}</h4>
                  <span style={note} title={t('recommendHint')}>ⓘ</span>
                </div>
                {recommended.length === 0 ? (
                  <p style={empty}>{t('emptyMarket')}</p>
                ) : (
                  <ul className="wx-market-grid">
                    {recommended.map((plugin) => (
                      <MarketCard
                        key={plugin.name}
                        plugin={plugin}
                        catalog={catalog}
                        locale={locale}
                        t={t}
                        host={host}
                        installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                        busyAction={busyActionFor(
                          installedState,
                          plugin,
                          installedEntries.find((row) => installedEntryMatches(row, plugin)),
                        )}
                        onActionError={setInstallError}
                        onOpen={() => setState((prev) => ({ ...prev, detail: plugin }))}
                      />
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}

          {state.tab === 'theme' &&
            (themeGroups.length === 0 ? (
              <p style={empty}>{t('emptyMarket')}</p>
            ) : (
              themeGroups.map((group) => (
                <section key={group.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={sectionHead}>
                    <h4 style={sectionTitle}>{categoryLabel(group.id, categories, locale)}</h4>
                    <span style={note}>{formatCount(group.items.length)}</span>
                  </div>
                  <ul className="wx-market-grid">
                    {group.items.map((plugin) => (
                      <MarketCard
                        key={plugin.name}
                        plugin={plugin}
                        catalog={catalog}
                        locale={locale}
                        t={t}
                        host={host}
                        installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                        busyAction={busyActionFor(
                          installedState,
                          plugin,
                          installedEntries.find((row) => installedEntryMatches(row, plugin)),
                        )}
                        onActionError={setInstallError}
                        onOpen={() => setState((prev) => ({ ...prev, detail: plugin }))}
                      />
                    ))}
                  </ul>
                </section>
              ))
            ))}

          {state.tab === 'favorites' &&
            (favoritePlugins.length === 0 ? (
              <p style={empty}>{t('emptyFavorites')}</p>
            ) : (
              <ul className="wx-market-grid">
                {favoritePlugins.map((plugin) => (
                  <MarketCard
                    key={plugin.name}
                    plugin={plugin}
                    catalog={catalog}
                    locale={locale}
                    t={t}
                    host={host}
                    installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                    busyAction={busyActionFor(
                      installedState,
                      plugin,
                      installedEntries.find((row) => installedEntryMatches(row, plugin)),
                    )}
                    onActionError={setInstallError}
                    onOpen={() => setState((prev) => ({ ...prev, detail: plugin }))}
                  />
                ))}
              </ul>
            ))}

          {state.tab === 'installed' &&
            (installedPlugins.length === 0 ? (
              <p style={empty}>
                {installedState.status === 'loading' ? t('loading') : t('emptyInstalled')}
              </p>
            ) : (
              <ul
                className="wx-market-card"
                style={{ listStyle: 'none', margin: 0, padding: 0, overflow: 'hidden' }}
              >
                {installedPlugins.map(({ entry, plugin }) => (
                  <li key={entry.id} className="wx-market-row">
                    <IconTile
                      icon={plugin?.icon ?? null}
                      name={entry.name}
                      size={40}
                      tint={plugin?.icon ? undefined : tintFor(entry.name)}
                    />
                    <div style={cardMain}>
                      <span style={cardName} title={entry.name}>{entry.name}</span>
                      <span style={cardMeta}>
                        {entry.description ??
                          ([entry.version ?? '', entry.sourceRef ?? ''].filter(Boolean).join(' · ') ||
                            entry.id)}
                      </span>
                      <span style={note}>
                        {marketStatusLabel(t, entry.status)}
                        {entry.error ? ` · ${entry.error}` : ''}
                      </span>
                    </div>
                    <div style={{ flex: 'none', display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                      <Button
                        disabled={installedBusyAction(installedState, entry.id) !== null}
                        onClick={() => {
                          void host.setEnabled(entry.id, !entry.enabled).catch((error: unknown) => {
                            setInstallError(messageOf(error))
                          })
                        }}
                      >
                        {installedBusyAction(installedState, entry.id) !== null
                          ? t('processing')
                          : entry.enabled
                            ? t('disable')
                            : t('enable')}
                      </Button>
                      <Button
                        disabled={installedBusyAction(installedState, entry.id) !== null}
                        onClick={() => {
                          void host.uninstall(entry.id).catch((error: unknown) => {
                            setInstallError(messageOf(error))
                          })
                        }}
                      >
                        {installedBusyAction(installedState, entry.id) === 'uninstall'
                          ? t('processing')
                          : t('uninstall')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ))}
        </>
      )}

      {installError !== null && (
        <p style={errorText}>
          {t('installFailed')}: {installError}
        </p>
      )}

      <Modal
        open={state.detail !== null}
        title={t('detailTitle')}
        closeLabel={t('close')}
        onClose={() => setState((prev) => ({ ...prev, detail: null }))}
      >
        {state.detail !== null && (
          <PluginDetail
            plugin={state.detail}
            catalog={catalog}
            locale={locale}
            t={t}
            host={host}
            installed={
              detail === null ? undefined : installedEntries.find((row) => installedEntryMatches(row, detail))
            }
            busyAction={
              detail === null
                ? null
                : busyActionFor(
                    installedState,
                    detail,
                    installedEntries.find((row) => installedEntryMatches(row, detail)),
                  )
            }
            onActionError={setInstallError}
          />
        )}
      </Modal>

      <Modal
        open={state.showAllCategories}
        title={t('moreCategories')}
        closeLabel={t('close')}
        onClose={() => setState((prev) => ({ ...prev, showAllCategories: false }))}
      >
        <div className="wx-market-chips">
          <button
            type="button"
            className="wx-market-chip"
            data-active={state.category === ''}
            onClick={() => {
              setState((prev) => ({ ...prev, category: '', showAllCategories: false }))
            }}
          >
            {t('allCategories')} ({formatCount(plugins.length)})
          </button>
          {orderedCategoryIds(categories).map((id) => (
            <button
              key={id}
              type="button"
              className="wx-market-chip"
              data-active={state.category === id}
              onClick={() =>
                setState((prev) => ({ ...prev, category: id, showAllCategories: false }))
              }
            >
              {categoryLabel(id, categories, locale)} ({formatCount(counts[id] ?? 0)})
            </button>
          ))}
        </div>
      </Modal>
    </div>
  )
}

/**
 * 按插件标识取忙态：安装中用目录短名，卸载 / 启停中用 entry.id。
 * 只有当前卡片对应的插件忙，才会影响这张卡。
 */
function busyActionFor(
  state: InstalledState,
  plugin: MarketPlugin,
  installed: InstalledPluginEntry | undefined,
): InstalledBusyAction | null {
  return (
    installedBusyAction(state, plugin.name) ??
    installedBusyAction(state, installed?.id)
  )
}

function CatalogNote(props: {
  state: MarketState
  channel: MarketChannel
  t: PluginsTranslate
}): React.ReactNode {
  const { state, channel, t } = props
  const catalog = state.catalog
  if (catalog === null) return null
  const upstream = catalog.upstream
  if (channel === 'dsh-community-market') {
    return (
      <p style={note}>
        {t('customSourceNote', { count: String(catalog.data.count) })}
      </p>
    )
  }
  if (upstream !== undefined && state.online) {
    return (
      <p style={note}>
        {t('upstreamNote', {
          name: upstream.name,
          updated: upstream.updated,
          count: String(upstream.count),
        })}
      </p>
    )
  }
  return (
    <p style={note}>
      {t('snapshotNote', {
        at: catalog.capturedAt?.slice(0, 10) ?? '—',
        count: String(upstream?.count ?? catalog.data.count),
        kept: String(catalog.data.plugins.length),
      })}
    </p>
  )
}

const cardNameButton: React.CSSProperties = {
  border: 0,
  background: '0 0',
  padding: 0,
  font: 'inherit',
  cursor: 'pointer',
  textAlign: 'left',
  minWidth: 0,
}

const shotImage = (src: string): React.CSSProperties => ({
  flex: 'none',
  width: 150,
  height: 96,
  objectFit: 'cover',
  borderRadius: 8,
  border: '1px solid var(--wx-border-l2)',
  display: 'block',
})

function MarketCard(props: {
  plugin: MarketPlugin
  catalog: MarketCatalog
  locale: string
  t: PluginsTranslate
  host: PluginsHost
  installed: InstalledPluginEntry | undefined
  /** 当前卡片对应插件正在进行的操作；null 表示空闲。 */
  busyAction: InstalledBusyAction | null
  onOpen: () => void
  onActionError: (message: string) => void
}): React.ReactNode {
  const { plugin, catalog, locale, t, host, installed, busyAction, onOpen, onActionError } = props
  const busy = busyAction !== null
  const disabled = installed !== undefined && !installed.enabled
  const favorite = marketStore.isFavorite(plugin.name)
  const categories = catalog.data.categories
  const description = pickMarketText(plugin.description, locale)
  const metaBits: string[] = []
  if (plugin.owner.length > 0) metaBits.push(plugin.owner)
  if (plugin.version !== null && plugin.version.length > 0) metaBits.push(`v${plugin.version}`)
  if (plugin.downloads !== null) metaBits.push(`⬇ ${formatCount(plugin.downloads)}`)
  if (plugin.stars !== null) metaBits.push(`★ ${formatCount(plugin.stars)}`)
  const categoryText =
    plugin.category.map((id) => categoryLabel(id, categories, locale)).join(' / ')
  const caps = capabilityLabels(plugin.capabilities).slice(0, 3)

  return (
    <li className="wx-market-card">
      <div style={cardHead}>
        <IconTile
          icon={plugin.icon}
          name={plugin.name}
          size={44}
          tint={plugin.icon ? undefined : tintFor(plugin.name)}
        />
        <div style={cardMain}>
          <button
            type="button"
            style={{ ...cardName, ...cardNameButton }}
            title={plugin.name}
            onClick={onOpen}
          >
            {plugin.name}
          </button>
          <span style={cardMeta}>{metaBits.join(' · ')}</span>
        </div>
        <div style={{ flex: 'none' }}>
          {installed ? (
            <Button onClick={onOpen} disabled={busy}>
              {busy ? t('processing') : disabled ? t('statusDisabled') : t('installed')}
            </Button>
          ) : (
            <Button
              primary
              disabled={busy}
              onClick={() => {
                void host.install(installRequestForPlugin(plugin), plugin.name).catch((error: unknown) => {
                  onActionError(messageOf(error))
                })
              }}
            >
              {busyAction === 'install' ? t('installing') : busy ? t('processing') : t('install')}
            </Button>
          )}
        </div>
      </div>

      {description.length > 0 && <p className="wx-market-desc">{description}</p>}

      <div className="wx-market-tags">
        {categoryText.length > 0 && <Tag>{categoryText}</Tag>}
        {caps.map((cap, index) => (
          <Tag key={`${cap}-${index}`}>{cap}</Tag>
        ))}
      </div>

      {plugin.screenshots.length > 0 && (
        <div className="wx-market-shot">
          {plugin.screenshots.map((src, index) => (
            <img key={`${src}-${index}`} src={src} alt="" style={shotImage(src)} loading="lazy" referrerPolicy="no-referrer" />
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button onClick={onOpen}>{t('openPage')}</Button>
        <button
          type="button"
          className="wx-market-chip"
          aria-pressed={favorite}
          title={favorite ? t('unfavorite') : t('favorite')}
          onClick={() => marketStore.toggleFavorite(plugin.name)}
        >
          {favorite ? '★' : '☆'}
        </button>
        {installed && (
          <Button
            disabled={busy}
            onClick={() => {
              void host.uninstall(installed.id).catch((error: unknown) => {
                onActionError(messageOf(error))
              })
            }}
          >
            {busyAction === 'uninstall' ? t('processing') : t('uninstall')}
          </Button>
        )}
      </div>
    </li>
  )
}

function marketStatusLabel(t: PluginsTranslate, status: InstalledPluginEntry['status']): string {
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

function PluginDetail(props: {
  plugin: MarketPlugin
  catalog: MarketCatalog | null
  locale: string
  t: PluginsTranslate
  host: PluginsHost
  installed: InstalledPluginEntry | undefined
  busyAction: InstalledBusyAction | null
  onActionError: (message: string) => void
}): React.ReactNode {
  const { plugin, catalog, locale, t, host, installed, busyAction, onActionError } = props
  const busy = busyAction !== null
  const categories = catalog?.data.categories ?? {}
  const description = pickMarketText(plugin.description, locale)
  const categoryText = plugin.category.map((id) => categoryLabel(id, categories, locale)).join(' / ')
  return (
    <>
      <div style={cardHead}>
        <IconTile
          icon={plugin.icon}
          name={plugin.name}
          size={48}
          tint={plugin.icon ? undefined : tintFor(plugin.name)}
        />
        <div style={cardMain}>
          <span style={{ ...cardName, whiteSpace: 'normal' }}>{plugin.name}</span>
          <span style={cardMeta}>
            {plugin.owner} · {t('version')} {plugin.version ?? '—'} · ⬇ {formatCount(plugin.downloads)} · ★ {formatCount(plugin.stars)}
          </span>
        </div>
      </div>

      {description.length > 0 && <p style={{ ...note, fontSize: 13, color: 'var(--wx-label-secondary)' }}>{description}</p>}
      {categoryText.length > 0 && (
        <div className="wx-market-tags">
          <Tag>{categoryText}</Tag>
        </div>
      )}

      <div>
        <p style={note}>{t('installCommand')}</p>
        <code style={code}>{plugin.install || '—'}</code>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {installed ? (
          <>
            <Button
              disabled={busy}
              onClick={() => {
                void host.setEnabled(installed.id, !installed.enabled).catch((error: unknown) => {
                  onActionError(messageOf(error))
                })
              }}
            >
              {busy ? t('processing') : installed.enabled ? t('disable') : t('enable')}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                void host.uninstall(installed.id).catch((error: unknown) => {
                  onActionError(messageOf(error))
                })
              }}
            >
              {busyAction === 'uninstall' ? t('processing') : t('uninstall')}
            </Button>
          </>
        ) : (
          <Button
            primary
            disabled={busy}
            onClick={() => {
              void host.install(installRequestForPlugin(plugin), plugin.name).catch((error: unknown) => {
                onActionError(messageOf(error))
              })
            }}
          >
            {busyAction === 'install' ? t('installing') : busy ? t('processing') : t('install')}
          </Button>
        )}
        <Button
          onClick={() => {
            void copyText(plugin.install)
          }}
        >
          {t('copyCommand')}
        </Button>
        {plugin.page.length > 0 && (
          <a style={{ alignSelf: 'center', fontSize: 13, color: 'var(--wx-state-business-primary)', textDecoration: 'none' }} href={plugin.page} target="_blank" rel="noreferrer">
            {t('openSource')}
          </a>
        )}
      </div>

      <p style={note}>{t('installTrust')}</p>
      <p style={note}>{t('realInstallNote')}</p>

      {plugin.capabilities.length > 0 && (
        <div>
          <p style={note}>{t('capabilities')}</p>
          <div className="wx-market-tags">
            {capabilityLabels(plugin.capabilities).map((cap, index) => (
              <Tag key={`${cap}-${index}`}>{cap}</Tag>
            ))}
          </div>
        </div>
      )}

      {plugin.capabilityRedLines.length > 0 && (
        <div>
          <p style={note}>{t('redLines')}</p>
          <p style={{ ...note, color: 'var(--wx-error)' }}>
            {plugin.capabilityRedLines.join(' · ')}
          </p>
        </div>
      )}

      {plugin.screenshots.length > 0 && (
        <div>
          <p style={note}>{t('screenshots')}</p>
          <div className="wx-market-shot">
            {plugin.screenshots.map((src, index) => (
              <img key={`${src}-${index}`} src={src} alt="" style={shotImage(src)} loading="lazy" referrerPolicy="no-referrer" />
            ))}
          </div>
        </div>
      )}

      <p style={note}>{t('installNote')}</p>
    </>
  )
}

/** 名称 → 稳定色相，用于没有图标的条目。 */
function tintFor(name: string): string {
  let hash = 0
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) % 360
  }
  return `hsl(${hash} 62% 46%)`
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const textarea = document.createElement('textarea')
    textarea.value = text
    document.body.appendChild(textarea)
    textarea.select()
    document.execCommand('copy')
    document.body.removeChild(textarea)
  }
}
