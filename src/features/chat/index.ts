/**
 * 对话域装配的统一出口。
 *
 * 主会话接入方式（改 `src/app/App.tsx` 或 `src/main.tsx`，本子任务无权改动）：
 *
 *   import { ChatDomain } from '@/features/chat'
 *   // <App/> 里把占位内容替换为 <ChatDomain />
 *
 * 装配是幂等的：重复挂载只会复用同一套模块系统 / cordis Context。
 */

export { ChatDomain } from './ChatDomain'
export { bootChatDomain } from './boot'
export type { ChatDomainSession, PluginFailure } from './boot'
export { BrandMark, BRAND_LOGO_SRC, BRAND_NAME } from './brand'
export { UI_CLIENT_PLUGINS, CLIENT_ENTRY_IDS, CLIENT_GRAPH_REV } from './roster'
export type { ClientPluginDescriptor } from './roster'
export { composeBootGraph, installModuleSystem, getFacade } from './module-system'
export { getStaticModules } from './static-modules'
