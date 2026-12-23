/**
 * 「插件市场」页（对齐桌面版的插件市场页）。
 *
 * 结构：
 *   - 标题「插件市场」+ 说明 + 右侧数据版本 / 更新目录 / 申请收录；
 *   - 「发现 / 主题 / 收藏 / 已安装」标签页；
 *   - 搜索 + AI 搜索开关 + 筛选 + 分类 pills（带数量）；
 *   - 发现：最近收录横滑 + 「让 AI 猜你喜欢什么插件」推荐网格；
 *   - 主题：按分类分组的网格；收藏 / 已安装：账本视图；
 *   - 条目详情弹层（含更新 / 回滚 / 完整性校验 / 安全审计）。
 *
 * 数据源见 `market/sources.ts`：dsh-market 走内置快照（可在线更新），
 * dsh-community-market 走自定义 URL。卡片字段（下载量 / star / 版本 / 作者 /
 * 能力 / 截图）全部来自目录条目，不做编造。
 *
 * 安全：目录是远端 JSON，图标 / 截图 / 详情页地址统一经
 * `safeResourceUrl` / `safeLinkUrl` 过滤，只放行 http(s)（图片额外允许
 * `data:image/*`），避免伪协议被当成链接执行。
 */

import React, { useSyncExternalStore } from 'react'
import {
  capabilityLabels,
  categoryLabel,
  countByCategory,
  formatCount,
  isNewerVersion,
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
import { openPage } from '@/features/pages/store'
import {
  installRequestForPlugin,
  installedEntryMatches,
  type InstalledPluginEntry,
  type PluginAuditResult,
  type PluginInstallStage,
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
import {
  Button,
  EmptyState,
  IconTile,
  LoadingState,
  Modal,
  Switch,
  Tag,
  safeLinkUrl,
  safeResourceUrl,
} from './components'
import type { PluginsKey } from './locales'

type PluginsTranslate = (key: PluginsKey, params?: Record<string, unknown>) => string

/** 安装阶段文案（与后端 `PluginInstallStage` 同序）。 */
const STAGE_LABELS: Record<'zh' | 'en', Record<PluginInstallStage, string>> = {
  zh: {
    prepare: '准备',
    download: '下载',
    extract: '解压',
    validate: '校验',
    install: '安装',
    reload: '加载',
    done: '完成',
  },
  en: {
    prepare: 'Preparing',
    download: 'Downloading',
    extract: 'Extracting',
    validate: 'Verifying',
    install: 'Installing',
    reload: 'Loading',
    done: 'Done',
  },
}

function stageLabel(stage: PluginInstallStage | undefined, locale: string): string {
  if (stage === undefined) return ''
  return STAGE_LABELS[locale === 'en' ? 'en' : 'zh'][stage] ?? stage
}

export interface MarketSectionInjected {
  t: PluginsTranslate
  /** 当前 active locale（`zh` / `en`），用于选描述文案。 */
  getLocale: () => string
  /** 真实安装 / 卸载 / 启停 / 更新 / 回滚入口。 */
  host: PluginsHost
}

export interface MarketSectionProps extends Partial<MarketSectionInjected> {
  close?: () => void
}

type Tab = 'discover' | 'theme' | 'favorites' | 'installed'

const TABS: readonly Tab[] = ['discover', 'theme', 'favorites', 'installed']

interface MarketState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  catalog: MarketCatalog | null
  error: string | null
  query: string
  category: string
  tab: Tab
  online: boolean
  /** 详情弹层里打开的插件短名；按名字重新解析，目录刷新后不会拿到旧对象。 */
  detailName: string | null
  showAllCategories: boolean
}

interface Notice {
  tone: 'error' | 'success' | 'info'
  text: string
}

interface MarketActions {
  install(plugin: MarketPlugin): void
  cancelInstall(plugin: MarketPlugin): void
  uninstall(entry: InstalledPluginEntry): void
  toggle(entry: InstalledPluginEntry): void
  update(entry: InstalledPluginEntry, version?: string): void
  rollback(entry: InstalledPluginEntry): void
  verify(entry: InstalledPluginEntry): void
  audit(entry: InstalledPluginEntry): void
  copy(text: string): void
}

const MARKET_CSS = `
.wx-market-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:0;padding:0;list-style:none}
@media (width<=1120px){.wx-market-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (width<=720px){.wx-market-grid{grid-template-columns:minmax(0,1fr)}}
.wx-market-card{border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-3);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px;min-width:0;box-sizing:border-box;transition:border-color .16s var(--wx-ease-in-out),box-shadow .16s var(--wx-ease-in-out)}
.wx-market-card:hover{border-color:var(--wx-label-dimmed);box-shadow:var(--wx-shadow-lv1)}
.wx-market-card[data-busy="true"]{opacity:.72}
.wx-market-desc{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-secondary);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.wx-market-tags{display:flex;gap:6px;flex-wrap:wrap}
.wx-market-shot{display:flex;gap:8px;overflow-x:auto;padding-bottom:2px}
.wx-market-shot img{flex:none;width:150px;height:96px;object-fit:cover;border-radius:8px;border:1px solid var(--wx-border-l2);display:block;background:var(--wx-bg-layer-1)}
.wx-market-hscroll{display:flex;gap:12px;overflow-x:auto;padding:0 0 6px;margin:0;list-style:none}
.wx-market-hscroll>li{flex:0 0 300px;min-width:0}
.wx-market-tabs{display:flex;align-items:center;gap:2px;border-bottom:1px solid var(--wx-border-l2);flex-wrap:wrap}
.wx-market-tab{height:34px;padding:0 12px;border:0;border-bottom:2px solid transparent;background:0 0;color:var(--wx-label-secondary);font-size:13px;line-height:20px;font-family:inherit;cursor:pointer}
.wx-market-tab:hover{color:var(--wx-label-primary)}
.wx-market-tab[data-active="true"]{color:var(--wx-label-primary);border-bottom-color:var(--wx-label-primary);font-weight:500}
.wx-market-tab:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:-2px;border-radius:6px}
.wx-market-chips{display:flex;gap:8px;flex-wrap:wrap}
.wx-market-chip{height:28px;padding:0 10px;border:1px solid var(--wx-border-l2);background:0 0;color:var(--wx-label-secondary);border-radius:999px;font-size:12px;line-height:18px;font-family:inherit;cursor:pointer;white-space:nowrap}
.wx-market-chip:hover{color:var(--wx-label-primary);border-color:var(--wx-border-l3)}
.wx-market-chip[data-active="true"]{background:var(--wx-bg-layer-1);color:var(--wx-label-primary);border-color:var(--wx-border-l3);font-weight:500}
.wx-market-chip:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:2px}
.wx-market-row{display:flex;align-items:center;gap:12px;padding:12px 14px}
.wx-market-row+.wx-market-row{border-top:1px solid var(--wx-border-l2)}
@media (width<=720px){.wx-market-row{align-items:flex-start;flex-wrap:wrap}.wx-market-row>div:last-child{margin-left:auto}}
.wx-market-list{margin:0;padding:0;list-style:none;overflow:hidden}
.wx-market-notice{margin:0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;border:1px solid transparent;position:sticky;top:0;z-index:6;backdrop-filter:blur(6px)}
.wx-market-notice[data-tone="error"]{color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 10%,transparent);border-color:color-mix(in srgb,var(--wx-error) 24%,transparent)}
.wx-market-notice[data-tone="success"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent);border-color:color-mix(in srgb,var(--wx-success) 24%,transparent)}
.wx-market-notice[data-tone="info"]{color:var(--wx-state-business-primary);background:color-mix(in srgb,var(--wx-state-business-primary) 8%,transparent);border-color:color-mix(in srgb,var(--wx-state-business-primary) 20%,transparent)}
.wx-market-search-clear{position:absolute;right:6px;top:50%;transform:translateY(-50%);width:22px;height:22px;border:0;border-radius:999px;background:0 0;color:var(--wx-label-tertiary);cursor:pointer;font-size:14px;line-height:1;display:inline-flex;align-items:center;justify-content:center}
.wx-market-search-clear:hover{background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary)}
.wx-market-kv{display:grid;grid-template-columns:96px minmax(0,1fr);gap:6px 10px;margin:0;font-size:12px;line-height:18px}
.wx-market-kv dt{color:var(--wx-label-tertiary)}
.wx-market-kv dd{margin:0;color:var(--wx-label-secondary);overflow-wrap:anywhere}
.wx-market-perms{display:flex;gap:4px;flex-wrap:wrap;margin-top:2px}
.wx-market-detail-section{display:flex;flex-direction:column;gap:6px}
.wx-market-detail-title{margin:0;font-size:12px;font-weight:600;line-height:18px;color:var(--wx-label-secondary)}
.wx-market-code{display:block;border:1px solid var(--wx-border-l2);background:var(--wx-bg-layer-1);border-radius:6px;padding:6px 8px;font-size:12px;line-height:18px;font-family:var(--wx-font-mono);color:var(--wx-label-primary);overflow-wrap:anywhere;user-select:all}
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
  padding: '0 30px 0 30px',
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
    detailName: null,
    showAllCategories: false,
  })
  const [reloadKey, setReloadKey] = React.useState(0)
  const [notice, setNotice] = React.useState<Notice | null>(null)
  const [audit, setAudit] = React.useState<{ id: string; result: PluginAuditResult } | null>(null)
  const [verify, setVerify] = React.useState<{ id: string; ok: boolean; reason?: string } | null>(null)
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
      setState((prev) =>
        prev.catalog === null && prev.status === 'ready' && prev.error === null
          ? prev
          : { ...prev, status: 'ready', catalog: null, error: null },
      )
      return undefined
    }
    let alive = true
    const sourceId: MarketSourceId =
      ledger.channel === 'dsh-market' ? (state.online ? 'official' : 'snapshot') : 'custom'
    // 已有目录时保持列表可见，只切到 loading 让刷新按钮转圈。
    setState((prev) => ({ ...prev, status: 'loading', error: null }))
    loadMarketCatalog(sourceId, ledger.customUrl || undefined).then(
      (loaded) => {
        if (!alive) return
        setState((prev) => ({ ...prev, status: 'ready', catalog: loaded.catalog, error: null }))
      },
      (error: unknown) => {
        if (!alive) return
        const message = messageOf(error)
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

  // 数据源切换后，旧分类可能在新目录里不存在；清掉，避免整页空列表。
  React.useEffect(() => {
    const categories = state.catalog?.data.categories
    if (categories === undefined || state.category.length === 0) return
    if (!(state.category in categories)) {
      setState((prev) => ({ ...prev, category: '' }))
    }
  }, [state.catalog, state.category])

  // 提示条自动消失；错误停留久一点，成功 / 信息短一点。
  React.useEffect(() => {
    if (notice === null) return undefined
    const timer = window.setTimeout(
      () => setNotice(null),
      notice.tone === 'error' ? 8000 : 4000,
    )
    return () => window.clearTimeout(timer)
  }, [notice])

  React.useEffect(() => {
    void host?.refresh()
  }, [host])

  if (t === undefined || getLocale === undefined || host === undefined) return null

  const locale = getLocale()
  const catalog = state.catalog
  const plugins = catalog?.data.plugins ?? []
  const categories = catalog?.data.categories ?? {}
  const counts = countByCategory(plugins)
  const visible = plugins.filter((plugin) => {
    if (state.category.length > 0 && !plugin.category.includes(state.category)) return false
    return matchesMarketPlugin(plugin, state.query, categories, locale)
  })
  const recommended = recommendedPlugins(visible, 12)
  const filtering = state.query.trim().length > 0 || state.category.length > 0
  // 搜索 / 分类过滤时「最近收录」也跟着过滤，避免展示与当前条件无关的条目。
  const recent = recentPlugins(filtering ? visible : plugins, 8)
  const installedEntries = installedState.entries
  /** 已安装条目（目录里能匹配到的补上图标 / 描述）。 */
  const installedPlugins = installedEntries.map((row) => {
    const match = plugins.find((plugin) => installedEntryMatches(row, plugin))
    return { entry: row, plugin: match }
  })
  const installedNeedle = state.query.trim().toLowerCase()
  const installedVisible = installedPlugins.filter(({ entry, plugin }) => {
    if (installedNeedle.length === 0) return true
    const haystack = [
      entry.name,
      entry.description ?? '',
      entry.version ?? '',
      entry.sourceRef ?? '',
      plugin?.description.en ?? '',
      plugin?.description.zh ?? '',
    ]
      .join('\n')
      .toLowerCase()
    return haystack.includes(installedNeedle)
  })
  const favoritePlugins = ledger.favorites
    .map((name) => plugins.find((plugin) => plugin.name === name))
    .filter((row): row is MarketPlugin => row !== undefined)
  const themeGroups = orderedCategoryIds(categories)
    .map((id) => ({ id, items: visible.filter((plugin) => plugin.category.includes(id)) }))
    .filter((group) => group.items.length > 0)
  const detailPlugin =
    state.detailName === null
      ? null
      : plugins.find((plugin) => plugin.name === state.detailName) ??
        (() => {
          // 目录里找不到（源切换 / 插件已下架）时，用已安装记录合成一个详情对象，
          // 至少能看到版本、状态、权限与操作按钮。
          const entry = installedEntries.find(
            (row) => row.name === state.detailName || row.id === state.detailName,
          )
          return entry === undefined ? null : pluginFromEntry(entry)
        })()
  const detailInstalled =
    detailPlugin === null
      ? undefined
      : installedEntries.find((row) => installedEntryMatches(row, detailPlugin))

  const tabLabel = (id: Tab): string =>
    id === 'discover'
      ? t('discoverTab')
      : id === 'theme'
        ? t('themeTab')
        : id === 'favorites'
          ? t('favoritesTab')
          : t('installedTab')

  const onTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % TABS.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = TABS.length - 1
    else return
    event.preventDefault()
    const id = TABS[next]
    setState((prev) => ({ ...prev, tab: id }))
    document.getElementById(`wx-market-tab-${id}`)?.focus()
  }

  const actions: MarketActions = {
    install: (plugin) => {
      setNotice(null)
      void host.install(installRequestForPlugin(plugin), plugin.name).then(
        () => setNotice({ tone: 'success', text: t('installSucceeded') }),
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('installFailed')}: ${messageOf(error)}` }),
      )
    },
    cancelInstall: (plugin) => {
      setNotice(null)
      void host.cancelInstall(plugin.name).then(
        () => setNotice({ tone: 'info', text: t('installCancelled') }),
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('installCancelFailed')}: ${messageOf(error)}` }),
      )
    },
    uninstall: (entry) => {
      setNotice(null)
      void host.uninstall(entry.id).then(
        () => setNotice({ tone: 'success', text: t('uninstallSucceeded') }),
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('uninstallFailed')}: ${messageOf(error)}` }),
      )
    },
    toggle: (entry) => {
      setNotice(null)
      void host.setEnabled(entry.id, !entry.enabled).then(
        () => setNotice({ tone: 'success', text: t('toggleSucceeded') }),
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('toggleFailed')}: ${messageOf(error)}` }),
      )
    },
    update: (entry, version) => {
      setNotice(null)
      void host.update(entry.id, version).then(
        () => setNotice({ tone: 'success', text: t('updateSucceeded') }),
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('updateFailed')}: ${messageOf(error)}` }),
      )
    },
    rollback: (entry) => {
      setNotice(null)
      void host.rollback(entry.id).then(
        () => setNotice({ tone: 'success', text: t('rollbackSucceeded') }),
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('rollbackFailed')}: ${messageOf(error)}` }),
      )
    },
    verify: (entry) => {
      setVerify(null)
      void host.verify(entry.id).then(
        (result) => {
          setVerify({ id: entry.id, ok: result.ok, ...(result.reason === undefined ? {} : { reason: result.reason }) })
          setNotice({
            tone: result.ok ? 'success' : 'error',
            text: result.ok
              ? t('verifyOk')
              : result.reason === 'missing'
                ? t('verifyMissing')
                : result.reason === 'no-integrity'
                  ? t('verifyNoIntegrity')
                  : t('verifyBad'),
          })
        },
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('verifyFailed')}: ${messageOf(error)}` }),
      )
    },
    audit: (entry) => {
      setAudit(null)
      void host.audit(entry.id).then(
        (result) => {
          setAudit({ id: entry.id, result })
          setNotice({ tone: result.ok ? 'success' : 'error', text: result.ok ? t('auditOk') : t('auditBad') })
        },
        (error: unknown) =>
          setNotice({ tone: 'error', text: `${t('auditFailed')}: ${messageOf(error)}` }),
      )
    },
    copy: (text) => {
      void copyText(text).then(
        () => setNotice({ tone: 'success', text: t('copied') }),
        () => setNotice({ tone: 'error', text: t('copyFailed') }),
      )
    },
  }

  const categoryChips = (includeAll: boolean, onSelect?: () => void): React.ReactNode => (
    <div className="wx-market-chips" role="group" aria-label={t('allCategories')}>
      {includeAll && (
        <button
          type="button"
          className="wx-market-chip"
          data-active={state.category === ''}
          aria-pressed={state.category === ''}
          onClick={() => {
            setState((prev) => ({ ...prev, category: '' }))
            onSelect?.()
          }}
        >
          {t('allCategories')} ({formatCount(plugins.length)})
        </button>
      )}
      {orderedCategoryIds(categories)
        .filter((id) => includeAll || (counts[id] ?? 0) > 0)
        .map((id) => (
          <button
            key={id}
            type="button"
            className="wx-market-chip"
            data-active={state.category === id}
            aria-pressed={state.category === id}
            onClick={() => {
              setState((prev) => ({ ...prev, category: prev.category === id ? '' : id }))
              onSelect?.()
            }}
          >
            {categoryLabel(id, categories, locale)} ({formatCount(counts[id] ?? 0)})
          </button>
        ))}
    </div>
  )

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
            loading={state.status === 'loading'}
            onClick={() => {
              setState((prev) => ({ ...prev, online: true }))
              // online 已经是 true 时改 state 不会触发 effect，必须再 bump 一次。
              setReloadKey((n) => n + 1)
            }}
            ariaLabel={t('refresh')}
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

      <div className="wx-market-tabs" role="tablist" aria-label={t('tabsLabel')}>
        {TABS.map((id, index) => (
          <button
            key={id}
            id={`wx-market-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={state.tab === id}
            aria-controls={`wx-market-panel-${id}`}
            tabIndex={state.tab === id ? 0 : -1}
            className="wx-market-tab"
            data-active={state.tab === id}
            onClick={() => setState((prev) => ({ ...prev, tab: id }))}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            {tabLabel(id)}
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
            type="search"
            style={search}
            value={state.query}
            placeholder={ledger.aiSearch ? t('aiSearchHint') : t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            onChange={(event) => setState((prev) => ({ ...prev, query: event.target.value }))}
          />
          {state.query.length > 0 && (
            <button
              type="button"
              className="wx-market-search-clear"
              aria-label={t('clearSearch')}
              title={t('clearSearch')}
              onClick={() => setState((prev) => ({ ...prev, query: '' }))}
            >
              ×
            </button>
          )}
        </div>
        <Button onClick={() => setState((prev) => ({ ...prev, showAllCategories: true }))}>
          {t('filter')}
        </Button>
      </div>

      {state.tab !== 'installed' && categoryChips(true)}

      {notice !== null && (
        <p
          className="wx-market-notice"
          data-tone={notice.tone}
          role={notice.tone === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      )}

      <CatalogNote state={state} channel={ledger.channel} t={t} />

      {(state.status === 'loading' || state.status === 'idle') && catalog === null && (
        <LoadingState label={t('loadingCatalog')} />
      )}
      {state.status === 'error' && (
        <EmptyState
          tone="error"
          icon="⚠️"
          title={t('loadFailed')}
          description={state.error ?? undefined}
          action={<Button onClick={() => setReloadKey((n) => n + 1)}>{t('retryLoad')}</Button>}
        />
      )}
      {needsCustomUrl && catalog === null && state.status !== 'error' && (
        <EmptyState
          icon="🔗"
          title={t('needCustomUrl')}
          action={<Button onClick={() => openPage('plugins')}>{t('sourceConfig')}</Button>}
        />
      )}

      {catalog !== null && state.status !== 'error' && (
        <>
          {state.tab === 'discover' && (
            <div id="wx-market-panel-discover" role="tabpanel" aria-labelledby="wx-market-tab-discover" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {filtering && (
                <p style={note}>{t('resultCount', { shown: String(visible.length), total: String(plugins.length) })}</p>
              )}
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
                        actions={actions}
                        installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                        busyAction={busyActionFor(
                          installedState,
                          plugin,
                          installedEntries.find((row) => installedEntryMatches(row, plugin)),
                        )}
                        stage={installedState.stages[plugin.name]}
                        onOpen={() => setState((prev) => ({ ...prev, detailName: plugin.name }))}
                      />
                    ))}
                  </ul>
                </section>
              )}
              {ledger.hiddenRecent && recent.length > 0 && (
                <div style={sectionHead}>
                  <h4 style={sectionTitle}>{t('recentTitle')}</h4>
                  <div style={{ marginLeft: 'auto' }}>
                    <Button onClick={() => marketStore.setHiddenRecent(false)}>{t('showRecent')}</Button>
                  </div>
                </div>
              )}

              <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={sectionHead}>
                  <h4 style={sectionTitle}>{t('recommendTitle')}</h4>
                  <span style={note} title={t('recommendHint')}>ⓘ</span>
                </div>
                {recommended.length === 0 ? (
                  <EmptyState icon="🔍" title={t('emptyMarket')} description={t('emptyMarketHint')} />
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
                        actions={actions}
                        installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                        busyAction={busyActionFor(
                          installedState,
                          plugin,
                          installedEntries.find((row) => installedEntryMatches(row, plugin)),
                        )}
                        stage={installedState.stages[plugin.name]}
                        onOpen={() => setState((prev) => ({ ...prev, detailName: plugin.name }))}
                      />
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}

          {state.tab === 'theme' && (
            <div id="wx-market-panel-theme" role="tabpanel" aria-labelledby="wx-market-tab-theme" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {themeGroups.length === 0 ? (
                <EmptyState icon="🗂️" title={t('emptyMarket')} description={t('emptyMarketHint')} />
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
                          actions={actions}
                          installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                          busyAction={busyActionFor(
                            installedState,
                            plugin,
                            installedEntries.find((row) => installedEntryMatches(row, plugin)),
                          )}
                          stage={installedState.stages[plugin.name]}
                          onOpen={() => setState((prev) => ({ ...prev, detailName: plugin.name }))}
                        />
                      ))}
                    </ul>
                  </section>
                ))
              )}
            </div>
          )}

          {state.tab === 'favorites' && (
            <div id="wx-market-panel-favorites" role="tabpanel" aria-labelledby="wx-market-tab-favorites">
              {favoritePlugins.length === 0 ? (
                <EmptyState icon="★" title={t('emptyFavorites')} description={t('emptyFavoritesHint')} />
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
                      actions={actions}
                      installed={installedEntries.find((row) => installedEntryMatches(row, plugin))}
                      busyAction={busyActionFor(
                        installedState,
                        plugin,
                        installedEntries.find((row) => installedEntryMatches(row, plugin)),
                      )}
                      stage={installedState.stages[plugin.name]}
                      onOpen={() => setState((prev) => ({ ...prev, detailName: plugin.name }))}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}

          {state.tab === 'installed' && (
            <div id="wx-market-panel-installed" role="tabpanel" aria-labelledby="wx-market-tab-installed" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {installedState.status === 'error' && (
                <EmptyState
                  tone="error"
                  icon="⚠️"
                  title={t('loadFailed')}
                  description={installedState.error ?? undefined}
                  action={<Button onClick={() => void host.refresh()}>{t('retryLoad')}</Button>}
                />
              )}
              {(installedState.status === 'loading' || installedState.status === 'idle') &&
                installedEntries.length === 0 && <LoadingState label={t('loading')} />}
              {installedState.status === 'ready' && installedEntries.length === 0 && (
                <EmptyState icon="📦" title={t('emptyInstalled')} description={t('emptyInstalledHint')} />
              )}
              {installedEntries.length > 0 && installedVisible.length === 0 && (
                <EmptyState icon="🔍" title={t('emptySearch')} />
              )}
              {installedVisible.length > 0 && (
                <>
                  {installedNeedle.length > 0 && (
                    <p style={note}>{t('resultCount', { shown: String(installedVisible.length), total: String(installedEntries.length) })}</p>
                  )}
                  <ul className="wx-market-card wx-market-list" style={{ padding: 0 }}>
                    {installedVisible.map(({ entry, plugin }) => (
                      <InstalledRow
                        key={entry.id}
                        entry={entry}
                        plugin={plugin}
                        t={t}
                        actions={actions}
                        busyAction={installedBusyAction(installedState, entry.id)}
                        updateAvailable={isNewerVersion(entry.version, plugin?.version ?? null)}
                        latestVersion={plugin?.version ?? null}
                        onOpen={() => setState((prev) => ({ ...prev, detailName: entry.name }))}
                      />
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}
        </>
      )}

      <Modal
        open={detailPlugin !== null}
        title={t('detailTitle')}
        closeLabel={t('close')}
        onClose={() => setState((prev) => ({ ...prev, detailName: null }))}
      >
        {detailPlugin !== null && (
          <PluginDetail
            plugin={detailPlugin}
            catalog={catalog}
            locale={locale}
            t={t}
            actions={actions}
            installed={detailInstalled}
            busyAction={busyActionFor(installedState, detailPlugin, detailInstalled)}
            stage={installedState.stages[detailPlugin.name]}
            audit={audit !== null && audit.id === detailInstalled?.id ? audit.result : null}
            verify={verify !== null && verify.id === detailInstalled?.id ? verify : null}
          />
        )}
      </Modal>

      <Modal
        open={state.showAllCategories}
        title={t('moreCategories')}
        closeLabel={t('close')}
        onClose={() => setState((prev) => ({ ...prev, showAllCategories: false }))}
      >
        {categoryChips(true, () => setState((prev) => ({ ...prev, showAllCategories: false })))}
      </Modal>
    </div>
  )
}

/**
 * 按插件标识取忙态：安装中用目录短名，卸载 / 启停 / 更新 / 回滚中用 entry.id。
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
        {t('customSourceNote', { count: String(catalog.data.plugins.length) })}
      </p>
    )
  }
  if (state.online) {
    // 在线源不一定带 `upstream` 信封，退回目录自身的 name / updated / count。
    return (
      <p style={note}>
        {t('upstreamNote', {
          name: upstream?.name ?? catalog.data.name,
          updated: upstream?.updated ?? catalog.data.updated,
          count: String(upstream?.count ?? catalog.data.count),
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

/** 卡片 / 详情头的元信息片段（作者 · 版本 · 下载 · Star）。 */
function pluginMetaBits(
  plugin: MarketPlugin,
  t: PluginsTranslate,
): string[] {
  const bits: string[] = []
  if (plugin.owner.length > 0) bits.push(plugin.owner)
  if (plugin.version !== null && plugin.version.length > 0) bits.push(`v${plugin.version}`)
  if (plugin.downloads !== null) bits.push(`${t('downloadsLabel')} ${formatCount(plugin.downloads)}`)
  if (plugin.stars !== null) bits.push(`${t('starsLabel')} ${formatCount(plugin.stars)}`)
  return bits
}

/** 目录里找不到已安装插件时，用安装记录合成一个最小目录条目。 */
function pluginFromEntry(entry: InstalledPluginEntry): MarketPlugin {
  return {
    name: entry.name,
    owner: '',
    url: entry.sourceRef ?? '',
    page: '',
    category: [],
    description:
      entry.description !== null && entry.description.length > 0
        ? { zh: entry.description, en: entry.description }
        : {},
    npm: entry.source === 'npm' ? entry.name : null,
    version: entry.version,
    stars: null,
    downloads: null,
    capabilities: [],
    capabilityRedLines: [],
    install: '',
    added: '',
    icon: null,
    screenshots: [],
  }
}

function MarketCard(props: {
  plugin: MarketPlugin
  catalog: MarketCatalog
  locale: string
  t: PluginsTranslate
  host: PluginsHost
  actions: MarketActions
  installed: InstalledPluginEntry | undefined
  /** 当前卡片对应插件正在进行的操作；null 表示空闲。 */
  busyAction: InstalledBusyAction | null
  /** 安装阶段（仅 busyAction === 'install' 时有值）。 */
  stage: PluginInstallStage | undefined
  onOpen: () => void
}): React.ReactNode {
  const { plugin, catalog, locale, t, actions, installed, busyAction, stage, onOpen } = props
  const busy = busyAction !== null
  const favorite = marketStore.isFavorite(plugin.name)
  const categories = catalog.data.categories
  const description = pickMarketText(plugin.description, locale)
  const metaBits = pluginMetaBits(plugin, t)
  const categoryText =
    plugin.category.map((id) => categoryLabel(id, categories, locale)).join(' / ')
  const caps = capabilityLabels(plugin.capabilities).slice(0, 3)
  const updateAvailable =
    installed !== undefined && isNewerVersion(installed.version, plugin.version)
  const statusTone: 'default' | 'success' | 'warn' =
    installed === undefined ? 'default' : updateAvailable ? 'warn' : installed.enabled ? 'success' : 'default'
  const statusText =
    installed === undefined
      ? t('install')
      : updateAvailable
        ? t('statusUpdateAvailable')
        : installed.enabled
          ? t('statusEnabled')
          : t('statusDisabled')

  return (
    <li className="wx-market-card" data-busy={busy}>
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
          <span style={cardMeta} title={metaBits.join(' · ')}>{metaBits.join(' · ')}</span>
        </div>
        <div style={{ flex: 'none', display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
          <Tag tone={statusTone}>{statusText}</Tag>
          {installed === undefined && busyAction === 'install' ? (
            <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
              <span style={{ fontSize: 11, color: 'var(--wx-label-secondary)' }}>
                {t('installing')} · {stageLabel(stage, locale)}
              </span>
              <Button onClick={() => actions.cancelInstall(plugin)}>{t('cancel')}</Button>
            </div>
          ) : installed === undefined ? (
            <Button primary onClick={() => actions.install(plugin)}>
              {t('install')}
            </Button>
          ) : updateAvailable ? (
            <Button
              primary
              loading={busyAction === 'update'}
              disabled={busy}
              title={t('updateHint')}
              onClick={() => actions.update(installed, plugin.version ?? undefined)}
            >
              {busyAction === 'update' ? t('updating') : t('updateTo', { version: plugin.version ?? '—' })}
            </Button>
          ) : (
            <Button onClick={onOpen} disabled={busy}>
              {t('installed')}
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
          {plugin.screenshots.flatMap((src, index) => {
            const safe = safeResourceUrl(src, true)
            if (safe === null) return []
            return (
              <img
                key={`${safe}-${index}`}
                src={safe}
                alt={`${plugin.name} ${index + 1}`}
                style={shotImage(safe)}
                loading="lazy"
                referrerPolicy="no-referrer"
              />
            )
          })}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button onClick={onOpen}>{t('openDetail')}</Button>
        <button
          type="button"
          className="wx-market-chip"
          aria-pressed={favorite}
          aria-label={favorite ? t('unfavorite') : t('favorite')}
          title={favorite ? t('unfavorite') : t('favorite')}
          onClick={() => marketStore.toggleFavorite(plugin.name)}
        >
          {favorite ? '★' : '☆'}
        </button>
        {installed !== undefined && (
          <>
            {installed.backupPath !== undefined && (
              <Button
                disabled={busy}
                title={t('rollbackHint')}
                onClick={() => actions.rollback(installed)}
              >
                {busyAction === 'rollback' ? t('rollingBack') : t('rollback')}
              </Button>
            )}
            <Button
              disabled={busy}
              onClick={() => actions.uninstall(installed)}
            >
              {busyAction === 'uninstall' ? t('processing') : t('uninstall')}
            </Button>
          </>
        )}
      </div>
    </li>
  )
}

function InstalledRow(props: {
  entry: InstalledPluginEntry
  plugin: MarketPlugin | undefined
  t: PluginsTranslate
  actions: MarketActions
  busyAction: InstalledBusyAction | null
  updateAvailable: boolean
  latestVersion: string | null
  onOpen: () => void
}): React.ReactNode {
  const { entry, plugin, t, actions, busyAction, updateAvailable, latestVersion, onOpen } = props
  const busy = busyAction !== null
  const permissions = entry.permissions ?? []
  const clientInject = entry.clientInject ?? []
  const shown = permissions.includes('*') ? ['*'] : permissions.slice(0, 4)
  const extra = permissions.includes('*') ? 0 : Math.max(0, permissions.length - shown.length)
  const statusTone: 'default' | 'success' | 'warn' | 'error' =
    entry.status === 'failed'
      ? 'error'
      : entry.status === 'loaded'
        ? 'success'
        : entry.status === 'disabled'
          ? 'default'
          : 'warn'
  const description =
    entry.description ??
    ([entry.version ?? '', entry.sourceRef ?? ''].filter(Boolean).join(' · ') || entry.id)

  return (
    <li className="wx-market-row" aria-busy={busy}>
      <IconTile
        icon={plugin?.icon ?? null}
        name={entry.name}
        size={40}
        tint={plugin?.icon ? undefined : tintFor(entry.name)}
      />
      <div style={cardMain}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
          <span style={cardName} title={entry.name}>{entry.name}</span>
          <Tag tone={statusTone}>{marketStatusLabel(t, entry.status)}</Tag>
          {updateAvailable && <Tag tone="warn">{t('statusUpdateAvailable')}</Tag>}
          {entry.sandbox === true && <Tag tone="info">{t('sandboxed')}</Tag>}
        </div>
        <span style={cardMeta} title={description}>{description}</span>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={note}>{entry.version !== null ? `v${entry.version}` : `${t('version')} —`}</span>
          {entry.sourceRef !== null && <span style={note}>· {entry.sourceRef}</span>}
          {typeof entry.integrity === 'string' && entry.integrity.length > 0 && (
            <Tag tone="success">{t('integrityOk')}</Tag>
          )}
          {shown.map((permission) => (
            <Tag key={permission}>{permission}</Tag>
          ))}
          {extra > 0 && <Tag>+{extra}</Tag>}
          {clientInject.slice(0, 2).map((dependency) => (
            <Tag key={`dep-${dependency}`} tone="info" title={t('dependencies')}>
              {dependency}
            </Tag>
          ))}
          {clientInject.length > 2 && (
            <Tag title={t('dependencies')}>+{clientInject.length - 2}</Tag>
          )}
        </div>
        {entry.error !== null && (
          <span style={{ ...note, color: 'var(--wx-error)' }}>{entry.error}</span>
        )}
      </div>
      <div
        style={{
          flex: 'none',
          display: 'inline-flex',
          gap: 8,
          alignItems: 'center',
          flexWrap: 'wrap',
          justifyContent: 'flex-end',
        }}
      >
        {updateAvailable && (
          <Button
            primary
            loading={busyAction === 'update'}
            disabled={busy}
            title={t('updateHint')}
            onClick={() => actions.update(entry, latestVersion ?? undefined)}
          >
            {busyAction === 'update' ? t('updating') : t('update')}
          </Button>
        )}
        {entry.backupPath !== undefined && (
          <Button
            loading={busyAction === 'rollback'}
            disabled={busy}
            title={t('rollbackHint')}
            onClick={() => actions.rollback(entry)}
          >
            {busyAction === 'rollback' ? t('rollingBack') : t('rollback')}
          </Button>
        )}
        <Button
          loading={busyAction === 'verify'}
          disabled={busy}
          onClick={() => actions.verify(entry)}
        >
          {t('verify')}
        </Button>
        <Button onClick={onOpen}>{t('openDetail')}</Button>
        <Button
          loading={busyAction === 'toggle'}
          disabled={busy}
          onClick={() => actions.toggle(entry)}
        >
          {entry.enabled ? t('disable') : t('enable')}
        </Button>
        <Button
          loading={busyAction === 'uninstall'}
          disabled={busy}
          onClick={() => actions.uninstall(entry)}
        >
          {t('uninstall')}
        </Button>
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
  actions: MarketActions
  installed: InstalledPluginEntry | undefined
  busyAction: InstalledBusyAction | null
  /** 安装阶段（仅 busyAction === 'install' 时有值）。 */
  stage: PluginInstallStage | undefined
  audit: PluginAuditResult | null
  verify: { ok: boolean; reason?: string } | null
}): React.ReactNode {
  const { plugin, catalog, locale, t, actions, installed, busyAction, stage, audit, verify } = props
  const busy = busyAction !== null
  const categories = catalog?.data.categories ?? {}
  const description = pickMarketText(plugin.description, locale)
  const categoryText = plugin.category.map((id) => categoryLabel(id, categories, locale)).join(' / ')
  const updateAvailable =
    installed !== undefined && isNewerVersion(installed.version, plugin.version)
  const page = safeLinkUrl(plugin.page)
  const source = safeLinkUrl(plugin.url)
  const metaBits = pluginMetaBits(plugin, t)
  const clientInject = installed?.clientInject ?? []
  const clientExternal = installed?.clientExternal ?? []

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
          <span style={cardMeta}>{metaBits.join(' · ')}</span>
        </div>
        <div style={{ flex: 'none', display: 'inline-flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' }}>
          {installed !== undefined && (
            <Tag tone={updateAvailable ? 'warn' : 'success'}>
              {updateAvailable ? t('statusUpdateAvailable') : t('installed')}
            </Tag>
          )}
        </div>
      </div>

      {description.length > 0 && (
        <p style={{ ...note, fontSize: 13, color: 'var(--wx-label-secondary)' }}>{description}</p>
      )}

      <dl className="wx-market-kv">
        <dt>{t('ownerLabel')}</dt>
        <dd>{plugin.owner.length > 0 ? plugin.owner : '—'}</dd>
        <dt>{t('version')}</dt>
        <dd>
          {plugin.version ?? '—'}
          {installed?.version !== null && installed?.version !== undefined
            ? ` · ${t('versionInstalled', { version: installed.version })}`
            : ''}
        </dd>
        <dt>{t('downloadsLabel')}</dt>
        <dd>{formatCount(plugin.downloads)}</dd>
        <dt>{t('starsLabel')}</dt>
        <dd>{formatCount(plugin.stars)}</dd>
        <dt>{t('added')}</dt>
        <dd>{plugin.added.length > 0 ? plugin.added : '—'}</dd>
        <dt>{t('sourceLabel')}</dt>
        <dd>{plugin.npm ?? (plugin.url.length > 0 ? plugin.url : '—')}</dd>
        {installed !== undefined && (
          <>
            <dt>{t('clientLabel')}</dt>
            <dd>{installed.client ?? '—'}</dd>
            <dt>{t('hostLabel')}</dt>
            <dd>{installed.host ?? '—'}</dd>
          </>
        )}
      </dl>

      {categoryText.length > 0 && (
        <div className="wx-market-tags">
          <Tag>{categoryText}</Tag>
        </div>
      )}

      {(plugin.install.length > 0 || page !== null || source !== null) && (
        <div className="wx-market-detail-section">
          {plugin.install.length > 0 && (
            <>
              <p className="wx-market-detail-title">{t('installCommandLabel')}</p>
              <code className="wx-market-code">{plugin.install}</code>
            </>
          )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {plugin.install.length > 0 && (
              <Button onClick={() => actions.copy(plugin.install)}>
                {t('copyCommand')}
              </Button>
            )}
            {page !== null && (
              <a
                style={{ alignSelf: 'center', fontSize: 13, color: 'var(--wx-state-business-primary)', textDecoration: 'none' }}
                href={page}
                target="_blank"
                rel="noreferrer"
              >
                {t('openPage')}
              </a>
            )}
            {source !== null && (
              <a
                style={{ alignSelf: 'center', fontSize: 13, color: 'var(--wx-state-business-primary)', textDecoration: 'none' }}
                href={source}
                target="_blank"
                rel="noreferrer"
              >
                {t('openSource')}
              </a>
            )}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {installed === undefined && busyAction === 'install' ? (
          <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--wx-label-secondary)' }}>
              {t('installing')} · {stageLabel(stage, locale)}
            </span>
            <Button onClick={() => actions.cancelInstall(plugin)}>{t('cancel')}</Button>
          </div>
        ) : installed === undefined ? (
          <Button primary onClick={() => actions.install(plugin)}>
            {t('installNow')}
          </Button>
        ) : (
          <>
            {updateAvailable && (
              <Button
                primary
                loading={busyAction === 'update'}
                disabled={busy}
                title={t('updateHint')}
                onClick={() => actions.update(installed, plugin.version ?? undefined)}
              >
                {busyAction === 'update' ? t('updating') : t('updateTo', { version: plugin.version ?? '—' })}
              </Button>
            )}
            {installed.backupPath !== undefined && (
              <Button
                loading={busyAction === 'rollback'}
                disabled={busy}
                title={t('rollbackHint')}
                onClick={() => actions.rollback(installed)}
              >
                {busyAction === 'rollback' ? t('rollingBack') : t('rollback')}
              </Button>
            )}
            <Button
              loading={busyAction === 'toggle'}
              disabled={busy}
              onClick={() => actions.toggle(installed)}
            >
              {installed.enabled ? t('disable') : t('enable')}
            </Button>
            <Button
              loading={busyAction === 'uninstall'}
              disabled={busy}
              onClick={() => actions.uninstall(installed)}
            >
              {t('uninstall')}
            </Button>
            <Button
              loading={busyAction === 'verify'}
              disabled={busy}
              onClick={() => actions.verify(installed)}
            >
              {t('verify')}
            </Button>
            <Button
              loading={busyAction === 'audit'}
              disabled={busy}
              onClick={() => actions.audit(installed)}
            >
              {t('audit')}
            </Button>
          </>
        )}
      </div>

      {audit !== null && <AuditBlock audit={audit} t={t} />}
      {verify !== null && <VerifyBlock verify={verify} t={t} />}

      {(clientInject.length > 0 || clientExternal.length > 0) && (
        <div className="wx-market-detail-section">
          <p className="wx-market-detail-title">{t('dependencies')}</p>
          <div className="wx-market-tags">
            {clientInject.map((dependency) => (
              <Tag key={`inject-${dependency}`} tone="info">{dependency}</Tag>
            ))}
            {clientExternal.map((dependency) => (
              <Tag key={`external-${dependency}`}>{dependency}</Tag>
            ))}
            {installed?.clientImmediately === true && (
              <Tag tone="success">{t('immediateLoad')}</Tag>
            )}
          </div>
        </div>
      )}

      {plugin.capabilities.length > 0 && (
        <div className="wx-market-detail-section">
          <p className="wx-market-detail-title">{t('capabilitiesLabel')}</p>
          <div className="wx-market-tags">
            {capabilityLabels(plugin.capabilities).map((cap, index) => (
              <Tag key={`${cap}-${index}`}>{cap}</Tag>
            ))}
          </div>
        </div>
      )}

      {plugin.capabilityRedLines.length > 0 && (
        <div className="wx-market-detail-section">
          <p className="wx-market-detail-title">{t('redLinesLabel')}</p>
          <p style={{ ...note, color: 'var(--wx-error)' }}>
            {plugin.capabilityRedLines.join(' · ')}
          </p>
        </div>
      )}

      {plugin.screenshots.length > 0 && (
        <div className="wx-market-detail-section">
          <p className="wx-market-detail-title">{t('screenshotsLabel')}</p>
          <div className="wx-market-shot">
            {plugin.screenshots.flatMap((src, index) => {
              const safe = safeResourceUrl(src, true)
              if (safe === null) return []
              return (
                <img
                  key={`${safe}-${index}`}
                  src={safe}
                  alt={`${plugin.name} ${index + 1}`}
                  style={shotImage(safe)}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              )
            })}
          </div>
        </div>
      )}

      <p style={note}>{t('installTrust')}</p>
      <p style={note}>{t('realInstallNote')}</p>
    </>
  )
}

function AuditBlock(props: { audit: PluginAuditResult; t: PluginsTranslate }): React.ReactNode {
  const { audit, t } = props
  return (
    <div className="wx-market-detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <p className="wx-market-detail-title">{t('security')}</p>
        <Tag tone={audit.ok ? 'success' : 'error'}>
          {audit.ok ? t('auditOk') : t('auditBad')}
        </Tag>
        {audit.signatureValid !== null && (
          <Tag tone={audit.signatureValid ? 'success' : 'error'}>
            {audit.signatureValid ? t('signatureValid') : t('signatureInvalid')}
          </Tag>
        )}
      </div>
      {audit.permissions.length > 0 && (
        <p style={note}>{t('permissionsDeclared', { list: audit.permissions.join(', ') })}</p>
      )}
      {audit.required.length > 0 && (
        <p style={note}>{t('requiredPermissions', { list: audit.required.join(', ') })}</p>
      )}
      {audit.missing.length > 0 && (
        <p style={{ ...note, color: 'var(--wx-error)' }}>
          {t('missingPermissions', { list: audit.missing.join(', ') })}
        </p>
      )}
      {audit.integrity !== null && (
        <p style={note}>SHA-256 {audit.integrity.slice(0, 16)}…</p>
      )}
    </div>
  )
}

function VerifyBlock(props: {
  verify: { ok: boolean; reason?: string }
  t: PluginsTranslate
}): React.ReactNode {
  const { verify, t } = props
  const text = verify.ok
    ? t('verifyOk')
    : verify.reason === 'missing'
      ? t('verifyMissing')
      : verify.reason === 'no-integrity'
        ? t('verifyNoIntegrity')
        : t('verifyBad')
  return (
    <div className="wx-market-detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <p className="wx-market-detail-title">{t('integrityLabel')}</p>
        <Tag tone={verify.ok ? 'success' : 'error'}>{text}</Tag>
      </div>
    </div>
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
