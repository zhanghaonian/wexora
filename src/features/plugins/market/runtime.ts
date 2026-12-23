/**
 * 浏览器侧插件运行时：把已安装插件的 client bundle 真正物化进框架的
 * ClientModuleSystem，并 apply 到对话域的 cordis Context。
 *
 * 与框架的差异：宿主把 client bundle 以 classic script 下发到
 * `/plugins/<id>/client.js`，由 boot graph 的 `loadBundle` 拉取；Wexora 没有
 * host 静态路由，因此这里通过 `pluginMarket.bundle` 取文本，用 Blob classic
 * script 执行 —— bundle 仍然只调用 `window.__ModuleLoader__.load({id, factory})`，
 * 之后由模块系统按同一语义物化。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ClientModuleSystem } from '@deepseek-ai/dsh-client-modules/client'
import type { InstalledPluginEntry, PluginMarketHost } from './host'

export interface LoadedClientPlugin {
  id: string
  moduleId: string
  fiber: { dispose?: () => Promise<void> }
}

/**
 * 从 loader-format bundle 文本里取它注册给 `__ModuleLoader__` 的模块 id。
 *
 * 包名（`entry.moduleId`）是常用约定，但不是契约：有的插件把 bundle 注册成
 * 别的 id（自建 bundle 名、`@scope/name/client` 之外的子路径等）。以 bundle
 * 实际注册的 id 为准，`invalidate` 与 `import` 才能对上，否则会出现
 * 「factory 已注册但 import 不到」/「重复注册」两类装载失败。
 */
export function pluginBundleModuleId(code: string, fallback: string): string {
  // `id` 不一定是对象字面量的第一个属性（压缩器可能重排），放宽到对象内部
  // 前 200 个字符内找；仍找不到才退回包名。
  const match =
    /__ModuleLoader__\.load\(\s*\{[\s\S]{0,200}?\bid:\s*['"]([^'"]+)['"]/.exec(code)
  const id = match?.[1]
  return typeof id === 'string' && id.length > 0 ? id : fallback
}

/**
 * 抽出 loader-format bundle 里 `require('...')` 的模块说明符。
 *
 * package.json 的 `dsh.client.inject` 只是声明，实际物化时 bundle 可能还
 * require 别的包（传递依赖、未声明的外部）。不预载它们就会在物化时抛
 * 「missed the module table」，插件静默失效。这里把声明与实际 require 合并
 * 成一份依赖集合，交给 `ensureDependency` 逐个预载。
 */
export function pluginBundleRequires(code: string): string[] {
  const seen = new Set<string>()
  for (const match of code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    if (typeof match[1] === 'string' && match[1].length > 0) seen.add(match[1])
  }
  return [...seen]
}

/** 执行 loader-format bundle：脚本加载后应调用 `__ModuleLoader__.load` 注册自身。 */
export function evaluatePluginBundle(code: string): Promise<void> {
  if (code.trim().length === 0) {
    return Promise.reject(new Error('插件 bundle 为空'))
  }
  return new Promise((resolve, reject) => {
    const blob = new Blob([code], { type: 'text/javascript' })
    const url = URL.createObjectURL(blob)
    const element = document.createElement('script')
    element.src = url
    element.async = true
    element.addEventListener(
      'load',
      () => {
        element.remove()
        URL.revokeObjectURL(url)
        resolve()
      },
      { once: true },
    )
    element.addEventListener(
      'error',
      () => {
        element.remove()
        URL.revokeObjectURL(url)
        reject(new Error('插件 bundle 脚本加载失败'))
      },
      { once: true },
    )
    document.head.append(element)
  })
}

class PluginRuntime {
  private ctx: Context | null = null
  private modules: ClientModuleSystem | null = null
  private host: PluginMarketHost | null = null
  private ensureDependency: ((id: string) => Promise<unknown>) | null = null
  private readonly loaded = new Map<string, LoadedClientPlugin>()
  private queue: Promise<unknown> = Promise.resolve()

  /** 由对话域装配层在模块系统就绪后调用。 */
  attach(
    ctx: Context,
    modules: ClientModuleSystem,
    host: PluginMarketHost | null,
    ensureDependency?: (id: string) => Promise<unknown>,
  ): void {
    this.ctx = ctx
    this.modules = modules
    this.host = host
    this.ensureDependency = ensureDependency ?? null
  }

  /** 单独补上 / 更换 host 客户端（插件域 apply 时的 bind 会调用）。 */
  setHost(host: PluginMarketHost): void {
    this.host = host
  }

  /** 对话域拆卸时清空运行时引用（fiber 由 ctx.fiber.dispose() 统一拆卸）。 */
  reset(): void {
    this.ctx = null
    this.modules = null
    this.loaded.clear()
  }

  isLoaded(id: string): boolean {
    return this.loaded.has(id)
  }

  loadedIds(): string[] {
    return [...this.loaded.keys()]
  }

  /** 串行执行一次变更，避免两个插件同时注册 / 物化造成竞态。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  async load(entry: InstalledPluginEntry): Promise<void> {
    if (entry.client === null) return
    await this.enqueue(async () => {
      if (this.loaded.has(entry.id)) return
      if (this.ctx === null || this.modules === null) {
        throw new Error('插件运行时尚未装配（对话域仍在启动）')
      }
      const bundle = await (this.host?.bundle(entry.id) ?? Promise.reject(new Error('缺少 host 客户端')))
      // 先保证插件声明的 client 依赖已注册（名册外的包在这里懒加载），
      // 否则 bundle 物化时的 require 会直接抛「missed the module table」。
      // 声明（clientInject / clientExternal）与 bundle 实际 require 合并，
      // 后者覆盖未声明的传递依赖。
      if (this.ensureDependency !== null) {
        const dependencies = new Set([
          ...entry.clientInject,
          ...entry.clientExternal,
          ...pluginBundleRequires(bundle.code),
        ])
        for (const dep of dependencies) {
          await this.ensureDependency(dep)
        }
      }
      const moduleId = pluginBundleModuleId(bundle.code, entry.moduleId || entry.name)
      // 上次装载若失败在「已注册未物化」之间，先丢弃 factory，避免重复注册报错。
      this.modules.invalidate(moduleId)
      await evaluatePluginBundle(bundle.code)
      const mod = await this.modules.import(moduleId)
      const fiber = (this.ctx as any).plugin(mod, entry.config ?? {}) as LoadedClientPlugin['fiber']
      this.loaded.set(entry.id, { id: entry.id, moduleId, fiber })
    })
  }

  async unload(id: string): Promise<void> {
    await this.enqueue(async () => {
      const loaded = this.loaded.get(id)
      if (loaded === undefined) return
      this.loaded.delete(id)
      try {
        await loaded.fiber.dispose?.()
      } catch {
        /* 单个插件拆卸失败不影响其它 */
      }
      // 丢弃 factory 与已物化记录，重装 / 重新启用时才能再次注册。
      if (this.modules !== null) this.modules.invalidate(loaded.moduleId)
    })
  }

  /** 启动时把已安装且启用的浏览器插件全部装载。 */
  async applyInstalled(entries: readonly InstalledPluginEntry[]): Promise<void> {
    const loaded: string[] = []
    for (const entry of entries) {
      if (!entry.enabled || entry.client === null) continue
      await this.load(entry).catch((error: unknown) => {
        console.error(`[wexora] 插件 ${entry.id} 浏览器端装载失败:`, error)
      })
      if (this.loaded.has(entry.id)) loaded.push(entry.id)
    }
    if (loaded.length > 0) {
      console.log(`[wexora] 插件浏览器端已装载：${loaded.join(', ')}`)
    }
  }
}

/** 全局唯一运行时：对话域装配层与插件页共用。 */
export const pluginRuntime = new PluginRuntime()
