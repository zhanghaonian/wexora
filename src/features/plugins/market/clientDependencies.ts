/**
 * 浏览器端插件依赖的按需预载。
 *
 * 宿主的 node half 会扫描 `dsh.client` 行，把每个 client 包都放进
 * `__DSH_BOOT__` 图，并在物化消费者前先注册依赖 factory。Wexora 的名册是
 * 手写的（`src/features/chat/roster.ts`），只含对话域要用的包；插件声明的
 * `dsh.client.inject` / `dsh.client_external` 里若出现名册外的包，
 * 浏览器侧 `require` 会因「不在种子表、未物化、无注册 factory」直接抛错。
 *
 * 这里为「本机已安装、但未进名册」的 client 包提供懒加载器：插件装载前
 * 先把它注册进 `__ModuleLoader__`（只注册 factory，不 apply —— apply 仍由
 * 各包自己的 roster 行或插件决定），这样 require 能拿到同一实例。
 *
 * 未安装的包没有加载器：插件若真依赖它，仍会失败，但错误回到插件自身，
 * 而不是在模块系统里炸掉整条装载链。
 */

type Loader = () => Promise<Record<string, unknown>>

/** 名册外、本机已安装的 client 包（key = 包名）。 */
const LOADERS: Record<string, Loader> = {
  '@deepseek-ai/dsh-client-ui-settings-plugins': () =>
    import('@deepseek-ai/dsh-client-ui-settings-plugins/client') as Promise<Record<string, unknown>>,
  '@deepseek-ai/dsh-client-ui-settings-plugin-inventory': () =>
    import('@deepseek-ai/dsh-client-ui-settings-plugin-inventory/client') as Promise<Record<string, unknown>>,
  // 这些包是 dsh-base / dsh-client-web 的传递依赖，本机已安装但不在对话域名册里。
  // 插件 bundle 的 `require(...)` 可能直接引用它们（无论 package.json 的
  // dsh.client.inject 有没有声明），不预载就会在物化时抛「missed the module table」。
  '@deepseek-ai/dsh-client-ui-brand-official': () =>
    import('@deepseek-ai/dsh-client-ui-brand-official/client') as Promise<Record<string, unknown>>,
  '@deepseek-ai/dsh-client-ui-directory-picker-browse': () =>
    import('@deepseek-ai/dsh-client-ui-directory-picker-browse/client') as Promise<Record<string, unknown>>,
  '@deepseek-ai/dsh-client-ui-directory-picker-native': () =>
    import('@deepseek-ai/dsh-client-ui-directory-picker-native/client') as Promise<Record<string, unknown>>,
  '@deepseek-ai/dsh-client-ui-goal': () =>
    import('@deepseek-ai/dsh-client-ui-goal/client') as Promise<Record<string, unknown>>,
  '@deepseek-ai/dsh-client-ui-trajectory': () =>
    import('@deepseek-ai/dsh-client-ui-trajectory/client') as Promise<Record<string, unknown>>,
  '@deepseek-ai/dsh-client-ui-workflow-run': () =>
    import('@deepseek-ai/dsh-client-ui-workflow-run/client') as Promise<Record<string, unknown>>,
}

/** `<id>/client` 与裸 id 解析到同一 exports（框架的归一化约定）。 */
function normalizeId(id: string): string {
  return id.replace(/\/client$/, '')
}

/**
 * 确保某个 client 依赖已在 `__ModuleLoader__` 注册。
 * @returns 是否已可用（已注册 / 本次注册成功）。
 */
export async function ensureClientDependency(id: string): Promise<boolean> {
  const key = normalizeId(id)
  const facade = (globalThis as { __ModuleLoader__?: any }).__ModuleLoader__
  if (facade === undefined) return false
  const factories = facade.__system?.factories as Map<string, unknown> | undefined
  if (factories?.has(key) === true) return true
  const loader = LOADERS[key]
  if (loader === undefined) return false
  try {
    const mod = await loader()
    // `/client` bundle 被 import 时通常已自行 `__ModuleLoader__.load` 注册过了；
    // 再登记一次会抛「duplicate factory registration」。先看一眼，缺了才补。
    const factoriesAfter = (globalThis as { __ModuleLoader__?: any }).__ModuleLoader__?.__system
      ?.factories as Map<string, unknown> | undefined
    if (factoriesAfter?.has(key) === true) return true
    facade.load({ id: key, factory: () => mod })
    return true
  } catch (error) {
    console.warn(`[wexora] 插件依赖预载失败：${key}`, error)
    return false
  }
}
