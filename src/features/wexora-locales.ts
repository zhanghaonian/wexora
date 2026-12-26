import type { Context } from '@deepseek-ai/cordis'
import { installI18nBridge } from './i18n-bridge'
import { WEXORA_CHAT_NS, zh as chatZh, en as chatEn } from './chat/locales'
import { WEXORA_PREVIEW_NS, zh as previewZh, en as previewEn } from './preview/locales'
import { WEXORA_SIDEBAR_NS, zh as sidebarZh, en as sidebarEn } from './sidebar-nav/locales'
import { WEXORA_TOPBAR_NS, zh as topbarZh, en as topbarEn } from './topbar/locales'
import { WEXORA_ONBOARDING_NS, zh as onboardingZh, en as onboardingEn } from './onboarding/locales'

export const WEXORA_LOCALE_NAMESPACES = [
  { ns: WEXORA_CHAT_NS, zh: chatZh, en: chatEn },
  { ns: WEXORA_PREVIEW_NS, zh: previewZh, en: previewEn },
  { ns: WEXORA_SIDEBAR_NS, zh: sidebarZh, en: sidebarEn },
  { ns: WEXORA_TOPBAR_NS, zh: topbarZh, en: topbarEn },
  { ns: WEXORA_ONBOARDING_NS, zh: onboardingZh, en: onboardingEn },
]

/** 在拥有 locale 服务的插件 apply 里调用一次（幂等，卸载随 ctx.effect 释放）。 */
export function installWexoraLocales(ctx: Context): void {
  ctx.effect(
    () => installI18nBridge(ctx, WEXORA_LOCALE_NAMESPACES),
    'wexora: i18n dictionaries and locale bridge',
  )
}
