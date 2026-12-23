/**
 * 插件域统一出口。
 *
 * 名册入口：`@wexora/client-ui-plugins`（在 `src/features/chat/roster.ts` 里），
 * 由对话域装配层 apply 进 cordis 客户端运行时。此处只导出域内能力，不自带 boot。
 */

export { apply, inject } from './client'
export { PluginsSection } from './PluginsSection'
export type { PluginsSectionInjected, PluginsSectionProps } from './PluginsSection'
export { MarketSection } from './MarketSection'
export type { MarketSectionInjected, MarketSectionProps } from './MarketSection'
export { BUILTIN_PLUGINS, builtinPlugin, builtinTint } from './builtin'
export type { BuiltinPlugin, BuiltinGroup, BuiltinActionKind } from './builtin'
export { Switch, Tag, Button, IconTile, Modal, Spinner, EmptyState, LoadingState } from './components'
export type { TagTone } from './components'
export { safeLinkUrl, safeResourceUrl } from './components'
export { PLUGINS_NS, zh, en } from './locales'
export type { PluginsKey } from './locales'
export { HostInventoryStore, emptyHostInventoryState } from './hostInventory'
export type { HostInventoryEntry, HostInventoryState } from './hostInventory'
export { marketStore, MarketStore } from './market/store'
export type { InstalledPlugin, MarketState } from './market/store'
export {
  pluginMarketHostFromApiBase,
  pluginMarketHostFromConnection,
  parseInstallSpec,
  repoFromUrl,
  installRequestForPlugin,
  installedEntryMatches,
  PluginMarketHost,
} from './market/host'
export type {
  InstalledPluginEntry,
  PluginAuditResult,
  PluginBundle,
  PluginInstallRequest,
  PluginMarketCall,
  PluginSource,
  PluginStatus,
} from './market/host'
export { installedStore, InstalledStore, emptyInstalledState, installedBusyAction } from './market/installed'
export type { InstalledState, InstalledBusyAction } from './market/installed'
export { pluginRuntime, evaluatePluginBundle } from './market/runtime'
export type { LoadedClientPlugin } from './market/runtime'
export type { PluginsHost } from './injected'
export {
  parseMarketCatalog,
  pickMarketText,
  categoryLabel,
  matchesMarketPlugin,
  compareVersions,
  isNewerVersion,
  MARKET_CATALOG_SCHEMA,
} from './market/catalog'
export type {
  MarketCatalog,
  MarketCatalogData,
  MarketCategory,
  MarketLocalizedText,
  MarketPlugin,
} from './market/catalog'
export { loadMarketCatalog, MARKET_SOURCES, DEFAULT_MARKET_SOURCE } from './market/sources'
export type { MarketSource, MarketSourceId, LoadedMarketCatalog } from './market/sources'
