/**
 * U-15：Wexora 自研界面的轻量 i18n 桥。
 *
 * 底层直接接官方 `ctx.locale`（LocaleRuntime）：
 *  - 字典通过 `ctx.locale.register(ns, locale, dict)` 注册进官方命名空间；
 *  - 当前语言与订阅直接复用 `ctx.locale.getSnapshot()` / `ctx.locale.subscribe()`；
 *  - React 组件用 `useT(ns)`（`useSyncExternalStore`，无定时器）在切语言时自动重渲染；
 *  - 非 React 的 store / DOM 注入代码用同步 `translate(ns, key, params)`。
 */
import { useCallback, useSyncExternalStore } from 'react'

export type Dict = Record<string, string>

export interface NamespaceSpec {
  ns: string
  zh: Dict
  en: Dict
}

interface LocaleRuntimeLike {
  register(ns: string, locale: string, dict: Dict): () => void
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string
  getSnapshot(): { active: string; revision?: number }
  subscribe(fn: () => void): () => void
}

let runtime: LocaleRuntimeLike | undefined
const localDicts = new Map<string, { zh: Dict; en: Dict }>()
let revision = 0
const listeners = new Set<() => void>()
let runtimeUnsub: (() => void) | undefined

function bump(): void {
  revision += 1
  for (const fn of [...listeners]) fn()
}

function ensureRuntimeSubscription(rt: LocaleRuntimeLike): void {
  if (runtimeUnsub !== undefined) return
  runtimeUnsub = rt.subscribe(() => bump())
}

/** 幂等安装桥并注册字典；重复安装不会重复注册同一命名空间。 */
export function installI18nBridge(
  source: { get(name: string): unknown; effect?: (fn: () => () => void, label?: string) => void },
  namespaces: NamespaceSpec[],
): () => void {
  const rt = (source.get('locale') ?? undefined) as LocaleRuntimeLike | undefined
  if (rt === undefined) return () => {}
  runtime = rt
  ensureRuntimeSubscription(rt)
  const disposers: Array<() => void> = []
  for (const spec of namespaces) {
    localDicts.set(spec.ns, { zh: spec.zh, en: spec.en })
    try {
      disposers.push(rt.register(spec.ns, 'zh', spec.zh))
      disposers.push(rt.register(spec.ns, 'en', spec.en))
    } catch {
      // 同 ns 已由前一次 apply 注册（热重载）：字典内容一致，直接复用。
    }
  }
  bump()
  return () => {
    for (const off of disposers.reverse()) {
      try {
        off()
      } catch {
        /* 已注销忽略 */
      }
    }
  }
}

function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  )
}

export function activeLocale(): 'zh' | 'en' {
  const id = runtime?.getSnapshot().active ?? 'zh'
  return id.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

/** 模块加载即登记本地字典，保证 installI18nBridge 尚未跑（或纯测试环境）时 translate 也能同步取词。 */
export function registerLocalDict(ns: string, zh: Dict, en: Dict): void {
  localDicts.set(ns, { zh, en })
}

export function translate(ns: string, key: string, params?: Record<string, unknown>): string {
  const pair = localDicts.get(ns)
  if (pair !== undefined) {
    const template = pair[activeLocale()]?.[key] ?? pair.zh?.[key]
    if (template !== undefined) return interpolate(template, params)
  }
  if (runtime !== undefined) {
    try {
      const out = runtime.bind(ns)(key, params)
      if (typeof out === 'string' && out.length > 0) return out
    } catch {
      // 字典尚未注册或 key 不在框架表中时回落到本地字典。
    }
  }
  return key
}

function subscribeBridge(listener: () => void): () => void {
  listeners.add(listener)
  if (runtime !== undefined) ensureRuntimeSubscription(runtime)
  return () => {
    listeners.delete(listener)
  }
}

function getRevision(): number {
  return revision
}

export function useI18nRevision(): number {
  return useSyncExternalStore(subscribeBridge, getRevision, getRevision)
}

/** React Hook：返回绑定到指定命名空间的响应式 `t`。 */
export function useT(ns: string): (key: string, params?: Record<string, unknown>) => string {
  const rev = useI18nRevision()
  return useCallback(
    (key: string, params?: Record<string, unknown>) => {
      void rev
      return translate(ns, key, params)
    },
    [ns, rev],
  )
}
