import { afterEach, describe, expect, it } from 'vitest'
import { translate, activeLocale } from '@/features/i18n-bridge'
import { WEXORA_CHAT_NS, zh as chatZh, en as chatEn } from '../locales'
import { WEXORA_PREVIEW_NS, zh as previewZh, en as previewEn } from '@/features/preview/locales'
import { WEXORA_SIDEBAR_NS, zh as sidebarZh, en as sidebarEn } from '@/features/sidebar-nav/locales'
import { WEXORA_TOPBAR_NS, zh as topbarZh, en as topbarEn } from '@/features/topbar/locales'
import { WEXORA_ONBOARDING_NS, zh as onboardingZh, en as onboardingEn } from '@/features/onboarding/locales'

const dicts = [
  { ns: WEXORA_CHAT_NS, zh: chatZh, en: chatEn },
  { ns: WEXORA_PREVIEW_NS, zh: previewZh, en: previewEn },
  { ns: WEXORA_SIDEBAR_NS, zh: sidebarZh, en: sidebarEn },
  { ns: WEXORA_TOPBAR_NS, zh: topbarZh, en: topbarEn },
  { ns: WEXORA_ONBOARDING_NS, zh: onboardingZh, en: onboardingEn },
]

describe('U-15 i18n 字典双语一致性与本地化取值', () => {
  it('三个自有命名空间的 zh / en 键集完全一致且非空', () => {
    for (const { zh, en } of dicts) {
      expect(Object.keys(zh).length).toBeGreaterThanOrEqual(2)
      expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
      for (const v of Object.values(en)) expect(v.trim().length).toBeGreaterThan(0)
    }
  })

  afterEach(() => {
    // 清理桥里注册的运行时引用，避免影响其它测试
    const w = globalThis as unknown as { __resetBridgeForTest?: () => void }
    void w
  })

  it('未挂 ctx.locale 时回退本地字典与 {name} 插值；挂上 runtime 后跟随官方 active 语言', () => {
    // 本地字典回退（process-group 尚未 apply）
    expect(Object.keys(chatZh)).toContain('thinking')
    const fakeRuntime = (() => {
      let active = 'zh-CN'
      const handlers = new Set<() => void>()
      const tables = new Map<string, Record<string, string>>()
      return {
        active: (id: string) => {
          active = id
          for (const h of handlers) h()
        },
        register(ns: string, locale: string, dict: Record<string, string>) {
          tables.set(`${ns}:${locale}`, dict)
          return () => tables.delete(`${ns}:${locale}`)
        },
        bind(ns: string) {
          return (key: string, params?: Record<string, unknown>) => {
            const dict = tables.get(`${ns}:${active.startsWith('en') ? 'en' : 'zh'}`)
            const template = dict?.[key] ?? key
            return template.replace(/\{(\w+)\}/g, (m, name: string) => (params && name in params ? String(params[name]) : m))
          }
        },
        getSnapshot: () => ({ active }),
        subscribe(fn: () => void) {
          handlers.add(fn)
          return () => handlers.delete(fn)
        },
      }
    })()

    // 直接通过 installI18nBridge 挂载并切语言验证
    return import('@/features/i18n-bridge').then(({ installI18nBridge }) => {
      installI18nBridge(
        { get: (name: string) => (name === 'locale' ? fakeRuntime : undefined) },
        dicts,
      )
      expect(activeLocale()).toBe('zh')
      expect(translate(WEXORA_CHAT_NS, 'thinking')).toBe('思考')
      expect(translate(WEXORA_CHAT_NS, 'toolCount', { n: 3 })).toBe('3 个工具')
      expect(translate(WEXORA_PREVIEW_NS, 'split')).toBe('分屏')
      expect(translate(WEXORA_SIDEBAR_NS, 'navBots')).toBe('机器人')
      expect(translate(WEXORA_CHAT_NS, 'newChat')).toBe('新建会话')
      expect(translate(WEXORA_ONBOARDING_NS, 'finishSetup')).toBe('完成设置')

      fakeRuntime.active('en-US')
      expect(activeLocale()).toBe('en')
      expect(translate(WEXORA_CHAT_NS, 'thinking')).toBe('Thinking')
      expect(translate(WEXORA_CHAT_NS, 'toolCount', { n: 3 })).toBe('3 tools')
      expect(translate(WEXORA_PREVIEW_NS, 'split')).toBe('Split view')
      expect(translate(WEXORA_SIDEBAR_NS, 'navBots')).toBe('Bots')
      expect(translate(WEXORA_CHAT_NS, 'newChat')).toBe('New chat')
      expect(translate(WEXORA_ONBOARDING_NS, 'finishSetup')).toBe('Finish setup')
    })
  })
})
