/**
 * 模型设置页 store：把三条 wire 领域拼成一份共享快照。
 *
 * 与 `@deepseek-ai/dsh-client-ui-settings-models` 的 ModelsSettingsStore
 * 同形（见其 README.zh.md「模型列表与端点询问」与 lib/types/client/store.d.ts）：
 *   - `llm.providers`：可配置提供方目录（含每条路由的存活／休眠状态）；
 *   - `settingsScope.describe()`：序列化 schema、分层脱敏值、secret slot；
 *   - `credentials.describe`：不含值的 configured / source / writable 徽标。
 * Host 始终是事实源；页面只持有脱敏后的 descriptor，写入走 wire 后重新拉取。
 */

import type {
  ConfigurableProviderView,
  CredentialView,
  IApiClient,
  SettingsNamespaceView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsSchemaOperations } from './schema-operations'

/**
 * 最小快照 store（getSnapshot / subscribe / update / set）。
 *
 * 这里没有从 `@deepseek-ai/dsh-client-runtime/client` 取 `createSnapshotStore`：
 * 那个包的 `/client` 是宿主以 classic script 下发的 loader-format bundle
 * （`window.__ModuleLoader__.load({...})`），不是 ES 模块；Vite 直接打包它只能
 * 得到 undefined。slot 的 `hooks.snapshot` 只要求 getSnapshot + subscribe，
 * 因此本地实现一份同步 store 即可。
 */
export function createSnapshotStore<T>(init: T): SnapshotStore<T> {
  let state = init
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    update: (mutator) => {
      // 浅拷贝：本域的 mutator 只赋值顶层字段（status / error / rows / ...），
      // 不原地改嵌套对象，因此旧快照引用不会被污染。
      const draft = { ...(state as unknown as Record<string, unknown>) } as unknown as T
      mutator(draft)
      state = draft
      for (const fn of [...listeners]) fn()
    },
    set: (next) => {
      state = next
      for (const fn of [...listeners]) fn()
    },
  }
}

/** 页面渲染的一行提供方。 */
export interface ProviderRow {
  /** 目录条目（路由 id、显示名、settings 地址、存活状态）。 */
  entry: ConfigurableProviderView
  /** 是否有任何层配置了该提供方（其 profile 解析得出）。 */
  configured: boolean
  /** 是否仅由用户层承载（删除会还原组合 base）。 */
  removable: boolean
  /** 解析后的 profile 所指名的凭据引用（`apiKeyEnv`）。 */
  apiKeyEnv: string | undefined
  /** `apiKeyEnv` 的凭据状态（一旦 describe 到）。 */
  credential: CredentialView | undefined
}

/** 页面快照。 */
export interface ModelsSettingsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** 整页加载失败文本；行级写入失败留在编辑器里。 */
  error: string | null
  /** 凭据补充信息失败；提供方／设置行仍可用。 */
  credentialError: string | null
  /** 设置提供方是否接受写入。 */
  writable: boolean
  /** 全部可配置提供方与其 configured / credential 状态。 */
  rows: readonly ProviderRow[]
  /** 按 ns 的 namespace 视图，供编辑器做 schema / 分层 / secret 读取。 */
  namespaces: ReadonlyMap<string, SettingsNamespaceView>
}

/** 把任意拒绝值转成人类可读文本。 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 派生提供方路由的约定凭据引用：页面从不询问环境变量名，键入的密钥存在该引用下，
 * profile 记为 `apiKeyEnv`。
 */
export function deriveKeyRef(provider: string): string {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

/** 解析后的 profile 所指名的凭据引用（其 `apiKeyEnv` 字段）。 */
export function apiKeyEnvOf(
  namespace: SettingsNamespaceView | undefined,
  path: readonly string[],
  schema: SettingsSchemaOperations,
): string | undefined {
  if (namespace === undefined) return undefined
  const profile = schema.getPath(namespace.value, path)
  if (typeof profile !== 'object' || profile === null) return undefined
  const ref = (profile as Record<string, unknown>).apiKeyEnv
  return typeof ref === 'string' && ref.length > 0 ? ref : undefined
}

/** 模型设置页控制器（每个设置面一份）。 */
export class ModelsSettingsStore {
  /** 页面渲染所用的快照（uSES 安全）。 */
  readonly store: SnapshotStore<ModelsSettingsState> = createSnapshotStore<ModelsSettingsState>({
    status: 'idle',
    error: null,
    credentialError: null,
    writable: false,
    rows: [],
    namespaces: new Map<string, SettingsNamespaceView>(),
  })

  /** 最新一次加载胜出；旧响应绝不覆盖新结果。 */
  private generation = 0

  constructor(
    private readonly api: Pick<IApiClient, 'settings' | 'credentials' | 'llm'>,
    private readonly schema: SettingsSchemaOperations,
    private readonly describeFace: SettingsDescribeFace,
  ) {}

  /**
   * 刷新整页快照：并行读提供方目录与 settings 镜像，再一次性 batch describe 所有
   * 被引用的凭据。提供方失败或首轮 settings 无应答会保留上一份好行并抛出错误。
   */
  async load(): Promise<void> {
    const generation = ++this.generation
    this.store.update((s) => {
      s.status = 'loading'
      s.error = null
    })

    let providers: readonly ConfigurableProviderView[]
    let writable: boolean
    let views: readonly SettingsNamespaceView[]
    try {
      const [providersResponse] = await Promise.all([this.api.llm.providers({}), this.describeFace.ensure()])
      if (!providersResponse.result.ok) throw new Error(providersResponse.result.error.message)
      const mirrored = this.describeFace.getSnapshot()
      if (mirrored.view === undefined) throw new Error(mirrored.error ?? 'settings are unavailable in this browser')
      providers = providersResponse.result.value.providers
      writable = mirrored.view.writable
      views = mirrored.view.namespaces
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((s) => {
        s.status = 'error'
        s.error = messageOf(error)
      })
      return
    }

    const namespaces = new Map<string, SettingsNamespaceView>(views.map((view) => [view.ns, view]))
    const rows: ProviderRow[] = providers.map((entry) => {
      const namespace = namespaces.get(entry.settingsNs)
      return {
        entry,
        configured:
          namespace !== undefined &&
          (entry.settingsPath.length === 0 || this.schema.getPath(namespace.value, entry.settingsPath) !== undefined),
        removable:
          namespace !== undefined &&
          entry.settingsPath.length > 0 &&
          this.schema.hasPath(namespace.user, entry.settingsPath) &&
          !this.schema.hasPath(namespace.base, entry.settingsPath),
        apiKeyEnv: apiKeyEnvOf(namespace, entry.settingsPath, this.schema),
        credential: undefined,
      }
    })

    const refs = [...new Set(rows.flatMap((row) => (row.apiKeyEnv === undefined ? [] : [row.apiKeyEnv])))]
    let credentials: Record<string, CredentialView> = {}
    let credentialError: string | null = null
    if (refs.length > 0) {
      try {
        const response = await this.api.credentials.describe({ refs })
        if (response.result.ok) credentials = response.result.value.credentials
        else credentialError = response.result.error.message
      } catch (error) {
        credentialError = messageOf(error)
      }
    }

    if (generation !== this.generation) return
    this.store.update((s) => {
      s.status = 'ready'
      s.error = null
      s.credentialError = credentialError
      s.writable = writable
      s.rows = rows.map((row) => ({
        ...row,
        ...(row.apiKeyEnv !== undefined && credentials[row.apiKeyEnv] !== undefined
          ? { credential: credentials[row.apiKeyEnv] }
          : {}),
      }))
      s.namespaces = namespaces
    })
  }
}

/** 一行是否已能作为模型请求方使用（路由已注册，且其具名凭据已存或无引用）。 */
export function providerUsable(row: ProviderRow): boolean {
  if (!row.entry.active) return false
  if (row.apiKeyEnv === undefined) return true
  return row.credential?.configured === true
}
