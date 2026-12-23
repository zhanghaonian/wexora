/**
 * 插件市场的 host 侧 RPC 客户端。
 *
 * 后端方法由 `server/src/methods/pluginMarket.ts` 注册（`pluginMarket.*`）。
 * 这里只依赖框架的 wire 形状：优先复用 `connection.rpc.call('/api', …)`，
 * 没有 connection 时退回 `fetch(location.origin + '/api/<method>')`，
 * 这样对话域装配早期（connection 插件尚未 apply）也能拉到已安装清单。
 */

import type { MarketPlugin } from './catalog'

export type PluginSource = 'npm' | 'github' | 'url' | 'local'

export type PluginStatus =
  | 'loaded'
  | 'failed'
  | 'disabled'
  | 'client-only'
  | 'missing'
  | 'pending'

/** 与 `server/src/services/pluginMarket.ts` 的 InstalledPluginRecord 同形。 */
export interface InstalledPluginEntry {
  id: string
  /** 包原名（浏览器 bundle 内嵌的模块 id，可能与目录 id 不同）。 */
  moduleId: string
  name: string
  version: string | null
  description: string | null
  source: PluginSource
  sourceRef: string | null
  host: string | null
  client: string | null
  clientInject: string[]
  clientImmediately: boolean
  clientExternal: string[]
  config: Record<string, unknown>
  enabled: boolean
  installedAt: string
  status: PluginStatus
  error: string | null
  /** 安装时计算的目录 SHA-256；旧记录可能为 null。 */
  integrity: string | null
  /** 插件声明的能力（`*` = 旧插件 / 不限制）。 */
  permissions: string[]
  /** 是否在 worker 沙箱里运行 host 入口。 */
  sandbox: boolean
  /** bundle patch（相对插件目录）；非空时按 patch 的 insert 行挂载。 */
  patch?: string | null
  /** 插件能力声明（`wexora.capabilities`，后端原样下发）。 */
  capabilities?: Record<string, unknown>
  /** 更新前的备份目录（仅更新失败 / 尚未清理时存在，回滚用）。 */
  backupPath?: string
  /** 签名（base64）与公钥（PEM）；未签名时为 null。 */
  signature?: string | null
  publicKey?: string | null
  path: string
}

export interface PluginInstallRequest {
  source: PluginSource
  name?: string
  version?: string
  repo?: string
  ref?: string
  /** GitHub 仓库内的子目录（`owner/repo#path:/sub`）。 */
  subdir?: string
  url?: string
  overwrite?: boolean
  enabled?: boolean
  /** 期望的包完整性：`sha256:<hex>` 或裸 hex。 */
  integrity?: string
  /** 安装请求 id：用于 `pluginMarket.cancel` / `installStatus` 进度轮询。 */
  requestId?: string
}

/** 安装阶段（与后端 `PluginInstallStage` 同序）。 */
export type PluginInstallStage =
  | 'prepare'
  | 'download'
  | 'extract'
  | 'validate'
  | 'install'
  | 'reload'
  | 'done'

export interface PluginInstallStatus {
  requestId: string
  stage: PluginInstallStage
  startedAt: number
}

export interface PluginBundle {
  id: string
  rev: string
  code: string
}

/** `pluginMarket.audit` 的返回：权限声明 / 静态扫描 / 签名。 */
export interface PluginAuditResult {
  ok: boolean
  missing: string[]
  permissions: string[]
  integrity: string | null
  signatureValid: boolean | null
  required: string[]
}

export type PluginMarketCall = (method: string, payload?: unknown) => Promise<unknown>

let rpcSeq = 0

/** 裸 fetch 版 RPC：与框架的 createWebConnectionRpc 同协议。 */
async function rawCall(apiBase: string, method: string, payload: unknown): Promise<unknown> {
  const rpcId = `wexora-${Date.now()}-${++rpcSeq}`
  const base = apiBase.replace(/\/+$/, '')
  const response = await fetch(`${base}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const full = (await response.json()) as {
    rpcId?: string
    result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } }
  }
  if (full.rpcId !== rpcId) throw new Error('rpcId mismatch')
  const result = full.result
  if (result === undefined || result.ok !== true) {
    throw new Error(result?.error?.message ?? result?.error?.code ?? '请求失败')
  }
  return result.value
}

/** 从 connection 服务抽出 RPC caller；不可用时返回 null。 */
export function pluginMarketCallFromConnection(connection: unknown): PluginMarketCall | null {
  const rpc = (connection as { rpc?: { call?: unknown } } | undefined)?.rpc
  if (rpc === undefined || typeof rpc.call !== 'function') return null
  const call = rpc.call.bind(rpc) as (
    channel: string,
    endpoint: string,
    payload: unknown,
  ) => Promise<{ ok?: boolean; value?: unknown }>
  return async (method, payload) => {
    const result = await call('/api', method, payload)
    if (result?.ok !== true) {
      const error = (result as { error?: { message?: string; code?: string } } | undefined)?.error
      throw new Error(error?.message ?? error?.code ?? 'pluginMarket 调用失败')
    }
    return result.value
  }
}

/** 从 connection 服务或 location.origin 构造 host 客户端。 */
export function pluginMarketHostFromConnection(connection: unknown): PluginMarketHost | null {
  const call = pluginMarketCallFromConnection(connection)
  if (call !== null) return new PluginMarketHost(call)
  const base = (connection as { api?: { resolveBase?: () => string } } | undefined)?.api
  const resolved = base?.resolveBase?.()
  const origin =
    resolved ?? (typeof location === 'undefined' ? '' : location.origin)
  if (origin.length === 0) return null
  return new PluginMarketHost((method, payload) => rawCall(`${origin}/api`, method, payload))
}

export function pluginMarketHostFromApiBase(apiBase: string): PluginMarketHost {
  return new PluginMarketHost((method, payload) => rawCall(apiBase, method, payload))
}

export class PluginMarketHost {
  constructor(private readonly call: PluginMarketCall) {}

  async list(): Promise<InstalledPluginEntry[]> {
    const value = (await this.call('pluginMarket.list', {})) as
      | { entries?: InstalledPluginEntry[] }
      | undefined
    return Array.isArray(value?.entries) ? value.entries : []
  }

  async install(request: PluginInstallRequest): Promise<InstalledPluginEntry> {
    const value = (await this.call('pluginMarket.install', request)) as
      | { entry?: InstalledPluginEntry }
      | undefined
    if (value?.entry === undefined) throw new Error('安装未返回插件条目')
    return value.entry
  }

  /** 取消进行中的安装（按 requestId；缺省时取消最早的一个）。 */
  async cancel(requestId?: string): Promise<{ cancelled: boolean; requestId: string | null }> {
    const value = (await this.call(
      'pluginMarket.cancel',
      requestId === undefined ? {} : { requestId },
    )) as { cancelled?: boolean; requestId?: string | null } | undefined
    return {
      cancelled: value?.cancelled === true,
      requestId: value?.requestId ?? null,
    }
  }

  /** 进行中的安装快照（进度轮询）。 */
  async installStatus(): Promise<PluginInstallStatus[]> {
    const value = (await this.call('pluginMarket.installStatus', {})) as
      | { installs?: PluginInstallStatus[] }
      | undefined
    return Array.isArray(value?.installs) ? value.installs : []
  }

  async uninstall(id: string): Promise<void> {
    await this.call('pluginMarket.uninstall', { id })
  }

  async setEnabled(id: string, enabled: boolean): Promise<InstalledPluginEntry> {
    const value = (await this.call('pluginMarket.setEnabled', { id, enabled })) as
      | { entry?: InstalledPluginEntry }
      | undefined
    if (value?.entry === undefined) throw new Error('启停未返回插件条目')
    return value.entry
  }

  async bundle(id: string): Promise<PluginBundle> {
    const value = (await this.call('pluginMarket.bundle', { id })) as PluginBundle | undefined
    if (value?.code === undefined) throw new Error('插件没有可加载的浏览器 bundle')
    return value
  }

  /** 复算目录指纹，发现安装后被篡改 / 磁盘损坏。 */
  async verify(id: string): Promise<{ ok: boolean; expected: string | null; actual: string; reason?: string }> {
    const value = (await this.call('pluginMarket.verify', { id })) as
      | { ok?: boolean; expected?: string | null; actual?: string; reason?: string }
      | undefined
    return {
      ok: value?.ok === true,
      expected: value?.expected ?? null,
      actual: value?.actual ?? '',
      ...(value?.reason === undefined ? {} : { reason: value.reason }),
    }
  }

  /** 更新到指定版本（不传则装最新）；后端会先备份旧目录，失败自动恢复。 */
  async update(id: string, version?: string): Promise<InstalledPluginEntry> {
    const value = (await this.call('pluginMarket.update', {
      id,
      ...(version === undefined ? {} : { version }),
    })) as { entry?: InstalledPluginEntry } | undefined
    if (value?.entry === undefined) throw new Error('更新未返回插件条目')
    return value.entry
  }

  /** 回滚到更新前的备份目录。 */
  async rollback(id: string): Promise<InstalledPluginEntry> {
    const value = (await this.call('pluginMarket.rollback', { id })) as
      | { entry?: InstalledPluginEntry }
      | undefined
    if (value?.entry === undefined) throw new Error('回滚未返回插件条目')
    return value.entry
  }

  /** 安全审计：权限声明 / 静态扫描 / 签名。 */
  async audit(id: string): Promise<PluginAuditResult> {
    const value = (await this.call('pluginMarket.audit', { id })) as
      | Partial<PluginAuditResult>
      | undefined
    return {
      ok: value?.ok === true,
      missing: Array.isArray(value?.missing) ? value.missing : [],
      permissions: Array.isArray(value?.permissions) ? value.permissions : [],
      integrity: value?.integrity ?? null,
      signatureValid: value?.signatureValid ?? null,
      required: Array.isArray(value?.required) ? value.required : [],
    }
  }

  /** 行表 patch 忽略项（重复 id 覆盖、非法条目等）。 */
  async patchWarnings(): Promise<string[]> {
    const value = (await this.call('pluginMarket.patchWarnings', {})) as
      | { warnings?: unknown }
      | undefined
    return Array.isArray(value?.warnings)
      ? value.warnings.filter((row): row is string => typeof row === 'string')
      : []
  }
}

/** 从 GitHub 仓库地址取 `owner/name`。 */
export function repoFromUrl(url: string): string | null {
  const match = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(url)
  if (match === null) return null
  return `${match[1]}/${match[2].replace(/\.git$/, '')}`
}

/**
 * 解析市场条目上的 `install` 命令（`dsh plugin --profile web add <spec>`）。
 * 支持 `github:owner/repo`、`owner/repo`、GitHub URL、npm 包名与 tarball URL。
 */
export function parseInstallSpec(command: string): PluginInstallRequest | null {
  const add = /\badd\s+([\s\S]*)$/.exec(command)
  const rest = (add?.[1] ?? command).trim()
  if (rest.length === 0) return null

  // 拆 token，保留引号内的整体（`add -w "https://….tgz"`）。
  const tokens = rest.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  const cleaned = tokens.map((token) => token.replace(/^["']|["']$/g, ''))

  // URL 源：任意 token 是 http(s) 就认它（.tgz / 面板地址）。
  const url = cleaned.find((token) => /^https?:\/\//i.test(token))
  if (url !== undefined) {
    if (url.toLowerCase().endsWith('.zip')) return null
    return { source: 'url', url }
  }

  // 其余取第一个非选项 token 作为 spec。
  const spec = cleaned.find((token) => !token.startsWith('-'))
  if (spec === undefined) return null

  const subdirOf = (value: string | undefined): string | undefined => {
    const trimmed = value?.replace(/^\/+/, '').replace(/\/+$/, '')
    return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
  }

  // github:owner/repo#path:/sub/dir
  const githubShortcut = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:#path:(.+))?$/.exec(spec)
  if (githubShortcut !== null) {
    const subdir = subdirOf(githubShortcut[2])
    return { source: 'github', repo: githubShortcut[1], ...(subdir !== undefined ? { subdir } : {}) }
  }

  // owner/repo#path:/sub/dir（不含 @，避免与 npm scope 冲突）
  const bareRepo = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:#path:(.+))?$/.exec(spec)
  if (bareRepo !== null && !spec.includes('@')) {
    const subdir = subdirOf(bareRepo[3])
    return {
      source: 'github',
      repo: `${bareRepo[1]}/${bareRepo[2]}`,
      ...(subdir !== undefined ? { subdir } : {}),
    }
  }

  const githubUrl = repoFromUrl(spec)
  if (githubUrl !== null) {
    const ref = /^(?:git\+)?https:\/\/github\.com\/[^/]+\/[^/]+(?:\.git)?(?:#(.+))?$/.exec(spec)
    const subdir = subdirOf(/\/(?:tree|blob)\/[^/]+\/(.+)$/.exec(spec)?.[1])
    return {
      source: 'github',
      repo: githubUrl,
      ...(ref?.[1] !== undefined ? { ref: ref[1] } : {}),
      ...(subdir !== undefined ? { subdir } : {}),
    }
  }

  // npm 包名：[@scope/]name[@version]
  const npm = /^(@[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|[A-Za-z0-9_.-]+)(?:@([A-Za-z0-9_.-]+))?$/.exec(spec)
  if (npm !== null) {
    return {
      source: 'npm',
      name: npm[1],
      ...(npm[2] !== undefined ? { version: npm[2] } : {}),
    }
  }
  return null
}

/** 把市场目录条目转成安装请求（npm 优先，其次 GitHub，最后 URL）。 */
export function installRequestForPlugin(plugin: MarketPlugin): PluginInstallRequest {
  const parsed = parseInstallSpec(plugin.install)
  if (parsed !== null) return parsed
  if (plugin.npm !== null && plugin.npm.length > 0) {
    return {
      source: 'npm',
      name: plugin.npm,
      ...(plugin.version !== null ? { version: plugin.version } : {}),
    }
  }
  const repo = repoFromUrl(plugin.url)
  if (repo !== null) return { source: 'github', repo }
  if (plugin.url.length > 0) return { source: 'url', url: plugin.url }
  return { source: 'npm', name: plugin.name }
}

/**
 * 判断已安装条目是否对应某个市场目录条目。
 * 目录的 `name` 可能是仓库短名，而安装后的 `entry.name` 是 npm 包名，
 * 因此同时按包名、sourceRef（GitHub / npm / 本地路径）与短名匹配。
 */
export function installedEntryMatches(
  entry: InstalledPluginEntry,
  plugin: MarketPlugin,
): boolean {
  if (entry.name === plugin.name || entry.moduleId === plugin.name) return true
  if (plugin.npm !== null && (entry.name === plugin.npm || entry.moduleId === plugin.npm)) {
    return true
  }
  const ref = entry.sourceRef
  if (ref !== null && ref.length > 0) {
    if (plugin.url.length > 0 && ref.includes(plugin.url)) return true
    if (plugin.url.length > 0 && ref.includes(plugin.url.replace(/^https?:\/\//, ''))) return true
    // npm 安装记录形如 `pkg@1.2.3` / `@scope/pkg@1.2.3`，目录的 npm 字段是不带版本的包名。
    const npmName = ref.startsWith('@') ? ref.split('@').slice(0, 2).join('@') : ref.split('@')[0]
    if (plugin.npm !== null && npmName === plugin.npm) return true
    if (ref.includes(plugin.name)) return true
  }
  return false
}
