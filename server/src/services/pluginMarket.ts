/**
 * 插件市场服务：把「安装」做成真实的下载 / 落地 / 加载闭环。
 *
 * 与框架的差异（诚实边界见交付报告）：
 *   - 安装是 `dsh plugin --profile <p> add <src>`，即 pnpm 在 profile 目录
 *     里解析依赖并写 `dsh.profile.bundles`，再由 cordis Loader 按 patch 挂载；
 *   - Wexora 后端不是 cordis host，也不能跑 pnpm。这里改为：
 *       1. 下载 npm / GitHub / 任意 tar.gz（或本地目录）到 `<dataDir>/plugins/<id>/`；
 *       2. 读取 `package.json`，识别 host 入口（cordis 插件模块）与 client 入口
 *          （`dsh.client` / `exports["./client"]`，或 Wexora 的 `wexora.*`）；
 *       3. host 端用真实的 cordis `Context` 动态 `import()` 并 `ctx.plugin()`；
 *       4. client 端由 `pluginMarket.bundle` 把 loader-format 文本下发给浏览器，
 *          浏览器侧物化进框架的 ClientModuleSystem（见 src/features/plugins）。
 *
 * 安全：解压时拒绝绝对路径 / `..` 段 / 符号链接；只执行用户显式安装、且来自
 * 市场目录或本机路径的包（与框架同款信任模型）。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { ensureDataDir } from '../store/paths.js'
import { RpcFailure } from '../rpc/protocol.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { auditLog } from './audit.js'
import type { PluginWebServerService } from './pluginWebServer.js'
import { HostEntryTable, evaluateValue, parsePluginPatch, type LoaderRow } from './pluginPatch.js'
import { PluginSandboxHost } from '../sandbox/PluginSandboxHost.js'
import type { ToolDefinition } from '../tools/registry.js'

export type PluginSource = 'npm' | 'github' | 'url' | 'local'

export type PluginStatus =
  | 'loaded'
  | 'failed'
  | 'disabled'
  | 'client-only'
  | 'missing'
  | 'pending'

/** 一个已安装插件的清单记录（`plugins.json` 的一行，也是 RPC 的投影）。 */
export interface InstalledPluginRecord {
  /** 包名（=== 目录 id / 模块图 entry id）。 */
  id: string
  /** 包原名（浏览器 bundle 内嵌的模块 id，可能与目录 id 不同，如 `@scope/pkg`）。 */
  moduleId: string
  name: string
  version: string | null
  description: string | null
  source: PluginSource
  sourceRef: string | null
  /** host 端入口（相对插件目录），null 表示纯浏览器插件。 */
  host: string | null
  /** bundle patch（相对插件目录）；非空时按 patch 的 insert 行挂载。 */
  patch: string | null
  /** client 端 bundle（相对插件目录），null 表示纯宿主插件。 */
  client: string | null
  clientInject: string[]
  clientImmediately: boolean
  clientExternal: string[]
  /** 传给 host 插件的 config（`wexora.config`）。 */
  config: Record<string, unknown>
  enabled: boolean
  installedAt: string
  status: PluginStatus
  error: string | null
  /** 安装时计算的目录内容 SHA-256；null 表示旧记录未计算。 */
  integrity: string | null
  /**
   * 插件声明的能力：`fs` / `net` / `shell` / `env` / `credentials` /
   * `settings` / `llm` / `sessions` / `workspace` / `tools` / `events` /
   * `webServer` / `host` / `*`。
   * 空数组或 `['*']` 表示旧插件（不限制，但会告警）；声明了具体能力时，
   * host 端只注入对应服务，静态扫描发现的未声明能力会拒绝安装。
   */
  permissions: string[]
  /** 是否在 worker 沙箱里运行 host 入口（`wexora.sandbox`）。 */
  sandbox: boolean
  /** 插件目录绝对路径。 */
  path: string
  /** 更新前的备份目录（P6-17 回滚用）。 */
  backupPath?: string
  /** 签名 / 公钥（P6-18）。 */
  signature?: string | null
  publicKey?: string | null
}

/** 宿主暴露给 host 插件的服务面（由 index.ts 注入）。 */
export interface PluginHostServices {
  tools?: { register(tool: unknown): void }
  events?: { publish(method: string, payload: unknown): void }
  /** 框架 `webServer` 兼容面：插件挂 HTTP / upgrade 路由（移动 API、面板等）。 */
  webServer?: PluginWebServerService
  /**
   * 延迟绑定的宿主服务：插件树在 open 时按启用态加载，而 sessions 等服务要
   * 到 index.ts 后半才构造。这里允许在构造完成后回填，下一个 load / enable
   * 即可见（已 loaded 的插件不受影响）。
   */
  settings?: unknown
  llm?: unknown
  sessions?: unknown
  [key: string]: unknown
}

export interface PluginInstallPayload {
  source: PluginSource
  name?: string
  version?: string
  repo?: string
  ref?: string
  /** GitHub 仓库内的子目录（`owner/repo#path:/sub`）。 */
  subdir?: string
  url?: string
  path?: string
  overwrite?: boolean
  enabled?: boolean
  /**
   * 期望的包完整性：`sha256:<hex>` 或裸 hex。提供时安装前校验，
   * 不匹配直接拒绝（防供应链投毒 / 下载损坏）。
   */
  integrity?: string
  /** 签名（base64）与公钥（PEM）；提供时安装前验签（P6-18）。 */
  signature?: string
  publicKey?: string
}

const MANIFEST_VERSION = 1
const HOST_VERSION = '0.1.0'
const DOWNLOAD_TIMEOUT_MS = 120_000
/** 下发给浏览器的 client bundle 大小上限（防止插件目录里的巨型文件打爆内存）。 */
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024

/**
 * 编译后位于 <root>/server/dist/services。
 * - `SERVER_ROOT`：后端目录（`<root>/server`），打包态为 `resources/server`。
 * - `PROJECT_ROOT`：上跳一层即项目根（dev）或 `resources`（打包态）。
 * - `NODE_MODULES_ROOT`：后端依赖所在处。dev 用仓库根 `node_modules`；
 *   打包态后端入口在 `resources/server/dist/index.js`，Node 的裸 import 只沿
 *   `resources/server` 向上查找，因此依赖被收集到 `resources/server/node_modules`。
 */
const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PROJECT_ROOT = path.resolve(SERVER_ROOT, '..')
const NODE_MODULES_ROOT = (() => {
  const repoModules = path.join(PROJECT_ROOT, 'node_modules')
  if (fs.existsSync(path.join(repoModules, '@deepseek-ai', 'cordis'))) return PROJECT_ROOT
  return SERVER_ROOT
})()

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((row): row is string => typeof row === 'string') : []
}

/** `exports["./client"]` / `exports["."]` 可以是字符串或 `{ default }`。 */
function exportPath(exportsField: unknown, subpath: string): string | null {
  if (typeof exportsField === 'string') return subpath === '.' ? exportsField : null
  if (!isObject(exportsField)) return null
  const entry = exportsField[subpath]
  if (typeof entry === 'string') return entry
  // 条件导出（`{ import: "./x.js", default: "./y.js" }`）：host 侧是 ESM，
  // 优先 import / module，再退回 node / default。数组则是按序兜底。
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const resolved = exportPath(item, '.')
      if (resolved !== null) return resolved
    }
    return null
  }
  if (isObject(entry)) {
    for (const condition of ['import', 'module', 'default', 'node']) {
      const candidate = entry[condition]
      if (typeof candidate === 'string') return candidate
      if (isObject(candidate)) {
        const nested = exportPath(candidate, '.')
        if (nested !== null) return nested
      }
    }
  }
  return null
}

/** 包名 → 目录名（`@scope/pkg` → `scope__pkg`）。 */
function sanitizeId(name: string): string {
  const cleaned = name
    .replace(/^@/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '__')
    .replace(/\.{2,}/g, '.')
  return cleaned.slice(0, 120)
}

function injectKeysOf(inject: unknown): string[] {
  if (inject === undefined || inject === null) return []
  if (Array.isArray(inject)) return inject.filter((row): row is string => typeof row === 'string')
  if (typeof inject === 'object') return Object.keys(inject as Record<string, unknown>)
  return []
}

interface PackageManifest {
  name: string
  version: string | null
  description: string | null
  wexoraHost: string | null
  wexoraClient: string | null
  wexoraClientInject: string[]
  wexoraClientImmediately: boolean
  wexoraClientExternal: string[]
  wexoraConfig: Record<string, unknown>
  wexoraPlatform: string | null
  wexoraInject: string[]
  wexoraImmediately: boolean
  wexoraExternal: string[]
  wexoraClientPath: string | null
  /** bundle patch（`dsh.bundle.patch`），存在时按 patch 挂载而非 import main。 */
  wexoraBundlePatch: string | null
  /** 插件声明的能力（`wexora.permissions` / `dsh.permissions`）。 */
  wexoraPermissions: string[]
  /** 是否在 worker 沙箱里运行 host 入口（`wexora.sandbox`）。 */
  wexoraSandbox: boolean
  topClient: string | null
  topHost: string | null
  main: string | null
  exportsMain: string | null
  exportsClient: string | null
}

function readPackageManifest(pkg: Record<string, unknown>): PackageManifest {
  const wexora = isObject(pkg.wexora) ? pkg.wexora : {}
  const pkgDsh = isObject(pkg.dsh) ? pkg.dsh : {}
  const clientSection = isObject(pkgDsh.client) ? pkgDsh.client : {}
  const bundleSection = isObject(pkgDsh.bundle) ? pkgDsh.bundle : {}
  return {
    name: asString(pkg.name) ?? '',
    version: asString(pkg.version),
    description: asString(pkg.description),
    wexoraHost: asString(wexora.host),
    wexoraClient: asString(wexora.client),
    wexoraClientInject: asStringArray(wexora.clientInject),
    wexoraClientImmediately: wexora.clientImmediately === true,
    wexoraClientExternal: asStringArray(wexora.clientExternal),
    wexoraConfig: isObject(wexora.config) ? wexora.config : {},
    wexoraPlatform: asString(clientSection.platform),
    wexoraInject: asStringArray(clientSection.inject),
    wexoraImmediately: clientSection.immediately === true,
    wexoraExternal: asStringArray(clientSection.external),
    wexoraClientPath: asString(clientSection.path),
    wexoraBundlePatch: asString(bundleSection.patch),
    wexoraPermissions: asStringArray(wexora.permissions ?? pkgDsh.permissions),
    wexoraSandbox: wexora.sandbox === true || pkgDsh.sandbox === true,
    topClient: asString(pkg.client),
    topHost: asString(pkg.host),
    main: asString(pkg.main),
    exportsMain: exportPath(pkg.exports, '.'),
    exportsClient: exportPath(pkg.exports, './client'),
  }
}

/**
 * 目录内容指纹：按相对路径排序后逐文件喂给 SHA-256。
 * 同一个包解压到不同目录也应得到同一个值（路径用相对路径）。
 */
function hashDirectory(dir: string): string {
  const hash = crypto.createHash('sha256')
  const walk = (current: string, rel: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const relPath = rel.length === 0 ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        walk(full, relPath)
      } else if (entry.isFile()) {
        hash.update(relPath)
        hash.update('\0')
        try {
          hash.update(fs.readFileSync(full))
        } catch {
          hash.update('<unreadable>')
        }
        hash.update('\0')
      }
    }
  }
  walk(dir, '')
  return hash.digest('hex')
}

/** 归一完整性字符串：支持 `sha256:<hex>` / 裸 hex / `sha256-<base64>`。 */
function normalizeIntegrity(value: string | undefined): string | null {
  if (value === undefined) return null
  const raw = value.trim()
  if (raw.length === 0) return null
  if (raw.startsWith('sha256-')) {
    try {
      return Buffer.from(raw.slice('sha256-'.length), 'base64').toString('hex')
    } catch {
      return null
    }
  }
  if (raw.startsWith('sha256:')) return raw.slice('sha256:'.length).toLowerCase()
  return raw.toLowerCase()
}

/** 能力 -> 允许注入的宿主服务名。`*` 不限制。 */
const PERMISSION_SERVICES: Readonly<Record<string, readonly string[]>> = {
  fs: ['fs'],
  net: ['webServer'],
  shell: ['tools'],
  env: [],
  credentials: ['credentials'],
  settings: ['settings'],
  llm: ['llm'],
  sessions: ['sessions'],
  workspace: ['workspace'],
  tools: ['tools'],
  events: ['events'],
  webServer: ['webServer'],
  host: ['settings', 'llm', 'sessions', 'workspace', 'credentials', 'tools', 'events', 'webServer', 'fs'],
}

/** 沙箱里可注入的宿主服务全集（`*` / `host` 权限时使用）。 */
const SANDBOX_SERVICES = [
  'settings',
  'llm',
  'sessions',
  'workspace',
  'credentials',
  'fs',
  'loader',
  'tools',
  'events',
  'webServer',
] as const

/** 返回允许注入的服务集合；null 表示不限制（旧插件 / `*`）。 */
function allowedServices(permissions: readonly string[]): Set<string> | null {
  if (permissions.includes('*')) return null
  const allowed = new Set<string>()
  for (const permission of permissions) {
    for (const service of PERMISSION_SERVICES[permission] ?? []) allowed.add(service)
  }
  return allowed
}

/**
 * 静态能力扫描：读插件入口（以及同目录少量 JS 文件），找出未声明的高危能力。
 * 不是完整的数据流分析，但能拦住「直接 require child_process / fs / 读 env」
 * 这类最常见的越权。
 */
function scanPluginSource(pkgDir: string, entryRel: string | null): Set<string> {
  const required = new Set<string>()
  const files: string[] = []
  const addFile = (rel: string): void => {
    const full = safeEntryPath(pkgDir, rel)
    if (full !== null && fs.existsSync(full)) files.push(full)
  }
  if (entryRel !== null) addFile(entryRel)
  // 入口同目录的 JS 文件也扫一遍（插件常把实现拆到 lib/ 下）。
  if (entryRel !== null) {
    const dir = path.dirname(path.join(pkgDir, entryRel))
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.(?:js|mjs|cjs|ts)$/.test(name)) continue
        const full = path.join(dir, name)
        if (fs.existsSync(full) && fs.statSync(full).isFile()) files.push(full)
      }
    } catch {
      /* 目录不存在 */
    }
  }
  let budget = 2 * 1024 * 1024
  for (const file of files) {
    if (budget <= 0) break
    let text: string
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    budget -= text.length
    if (/child_process|node:child_process/.test(text)) required.add('shell')
    if (/(?:from|require\()\s*['"](?:node:)?fs(?:\/promises)?['"]/.test(text)) required.add('fs')
    if (/(?:from|require\()\s*['"](?:node:)?(?:http|https|net|tls)['"]/.test(text) || /\bfetch\s*\(/.test(text)) {
      required.add('net')
    }
    if (/\bprocess\.env\b/.test(text)) required.add('env')
    if (/\b(?:credentials|apiKey|api_key)\b/.test(text)) required.add('credentials')
  }
  return required
}

function buildRecord(
  manifest: PackageManifest,
  pkgDir: string,
  source: PluginSource,
  sourceRef: string | null,
  enabled: boolean,
  integrity: string,
  signature?: string | null,
  publicKey?: string | null,
): InstalledPluginRecord {
  const name = manifest.name
  const id = sanitizeId(name)
  if (id.length === 0 || id === '.' || id === '..' || /[/\\]/.test(id)) {
    throw new RpcFailure('bad-package', 'package.json 的 name 无法用作插件 id')
  }

  const clientRel =
    manifest.wexoraClient ??
    manifest.wexoraClientPath ??
    manifest.exportsClient ??
    manifest.topClient ??
    'client.js'
  const hostRel =
    manifest.wexoraHost ?? manifest.topHost ?? manifest.exportsMain ?? manifest.main ?? 'index.js'

  const platformOk =
    manifest.wexoraPlatform === null ||
    manifest.wexoraPlatform === '' ||
    manifest.wexoraPlatform === 'web'
  // 入口路径一并按「不得越出插件目录」校验；清单里写 ../../ 的直接当不存在。
  const clientFull = platformOk ? safeEntryPath(pkgDir, clientRel) : null
  const hostFull = safeEntryPath(pkgDir, hostRel)
  const patchFull =
    manifest.wexoraBundlePatch !== null ? safeEntryPath(pkgDir, manifest.wexoraBundlePatch) : null
  const clientExists = clientFull !== null && fs.existsSync(clientFull)
  const hostExists = hostFull !== null && fs.existsSync(hostFull)
  const patchExists = patchFull !== null && fs.existsSync(patchFull)

  if (!clientExists && !hostExists && !patchExists) {
    throw new RpcFailure(
      'bad-package',
      '插件包没有可加载的入口：host（wexora.host / exports["."] / main）、client（dsh.client + exports["./client"]）或 dsh.bundle.patch 都不存在',
    )
  }

  const clientInject = manifest.wexoraInject.length > 0 ? manifest.wexoraInject : manifest.wexoraClientInject
  const clientExternal =
    manifest.wexoraExternal.length > 0 ? manifest.wexoraExternal : manifest.wexoraClientExternal
  const clientImmediately = manifest.wexoraImmediately || manifest.wexoraClientImmediately

  return {
    id,
    moduleId: name,
    name,
    version: manifest.version,
    description: manifest.description,
    source,
    sourceRef,
    host: hostExists ? hostRel : null,
    patch: patchExists ? (manifest.wexoraBundlePatch as string) : null,
    client: clientExists ? clientRel : null,
    clientInject,
    clientImmediately,
    clientExternal,
    config: manifest.wexoraConfig,
    enabled,
    installedAt: new Date().toISOString(),
    status: enabled ? 'pending' : 'disabled',
    error: null,
    integrity,
    ...(signature === undefined || signature === null ? {} : { signature }),
    ...(publicKey === undefined || publicKey === null ? {} : { publicKey }),
    // 旧插件没有 permissions：按 `['*']` 迁移，但安装时会告警。
    permissions: manifest.wexoraPermissions.length > 0 ? manifest.wexoraPermissions : ['*'],
    sandbox: manifest.wexoraSandbox,
    path: pkgDir,
  }
}

function normalizeRecord(value: unknown): InstalledPluginRecord | null {
  if (!isObject(value)) return null
  const id = asString(value.id)
  const name = asString(value.name)
  if (id === null || name === null) return null
  const status = asString(value.status) ?? 'pending'
  return {
    id,
    moduleId: asString(value.moduleId) ?? name,
    name,
    version: asString(value.version),
    description: asString(value.description),
    source: (asString(value.source) ?? 'local') as PluginSource,
    sourceRef: asString(value.sourceRef),
    host: asString(value.host),
    patch: asString(value.patch),
    client: asString(value.client),
    clientInject: asStringArray(value.clientInject),
    clientImmediately: value.clientImmediately === true,
    clientExternal: asStringArray(value.clientExternal),
    config: isObject(value.config) ? value.config : {},
    enabled: value.enabled !== false,
    installedAt: asString(value.installedAt) ?? new Date(0).toISOString(),
    status: (
      ['loaded', 'failed', 'disabled', 'client-only', 'missing', 'pending'].includes(status)
        ? status
        : 'pending'
    ) as PluginStatus,
    error: asString(value.error),
    integrity: asString(value.integrity),
    signature: asString(value.signature),
    publicKey: asString(value.publicKey),
    permissions: asStringArray(value.permissions).length > 0 ? asStringArray(value.permissions) : ['*'],
    sandbox: value.sandbox === true,
    path: asString(value.path) ?? '',
  }
}

function readString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length)
  const nul = slice.indexOf(0)
  const text = (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8')
  return text.replace(/\s+$/g, '')
}

function readOctal(block: Buffer, start: number, length: number): number {
  const slice = block.subarray(start, start + length)
  const nul = slice.indexOf(0)
  const text = (nul >= 0 ? slice.subarray(0, nul) : slice).toString('ascii').trim()
  if (text.length === 0) return 0
  const value = Number.parseInt(text, 8)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

function parsePaxPath(data: Buffer): string | null {
  const text = data.toString('utf8')
  let offset = 0
  while (offset < text.length) {
    const space = text.indexOf(' ', offset)
    if (space < 0) break
    const length = Number.parseInt(text.slice(offset, space), 10)
    if (!Number.isFinite(length) || length <= 0) break
    const record = text.slice(space + 1, offset + length)
    const match = /^path=(.*)$/m.exec(record)
    if (match?.[1] !== undefined) return match[1].replace(/\n$/, '')
    offset += length
  }
  return null
}

function safeRelative(rawName: string): string | null {
  const normalized = rawName.replace(/\\/g, '/')
  if (normalized.length === 0) return null
  if (normalized.includes('\0')) return null
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null
  const parts = normalized.split('/').filter((part) => part.length > 0 && part !== '.')
  if (parts.some((part) => part === '..')) return null
  const rel = parts.join('/')
  if (rel.length === 0) return null
  return rel
}

/**
 * 把清单里的入口路径（host / client）解析成插件目录内的安全路径。
 * 清单来自下载的包，可能写 `../../etc/passwd`；不校验就会让 host 端
 * `import()` 任意文件、或让 bundle 读取任意文件下发给浏览器。
 */
function safeEntryPath(root: string, rel: string): string | null {
  const safe = safeRelative(rel)
  if (safe === null) return null
  const full = path.join(root, safe)
  return isSafePluginPath(root, full) ? full : null
}

/** 解压 .tar.gz 到 dest，返回 dest。 */
export function extractTarGz(archiveFile: string, dest: string): string {
  const compressed = fs.readFileSync(archiveFile)
  let tar: Buffer
  try {
    tar = zlib.gunzipSync(compressed)
  } catch (error) {
    throw new RpcFailure('bad-archive', `无法解压（不是有效的 .tar.gz）：${messageOf(error)}`)
  }
  fs.mkdirSync(dest, { recursive: true })

  let offset = 0
  let longName: string | null = null
  let paxPath: string | null = null
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const nameField = readString(header, 0, 100)
    const size = readOctal(header, 124, 12)
    const type = String.fromCharCode(header[156] ?? 0)
    const prefix = readString(header, 345, 155)
    offset += 512

    const dataStart = offset
    const dataEnd = offset + size
    if (dataEnd > tar.length) break
    const data = tar.subarray(dataStart, dataEnd)
    offset = dataEnd + ((512 - (size % 512)) % 512)

    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '')
      continue
    }
    if (type === 'x' || type === 'X') {
      paxPath = parsePaxPath(data)
      continue
    }
    if (type === 'g') continue

    const rawName = longName ?? paxPath ?? (prefix.length > 0 ? `${prefix}/${nameField}` : nameField)
    longName = null
    paxPath = null
    const rel = safeRelative(rawName)
    if (rel === null) continue
    const out = path.join(dest, rel)

    try {
      if (type === '5') {
        fs.mkdirSync(out, { recursive: true })
        continue
      }
      if (type === '2' || type === '1') continue
      if (type !== '0' && type !== '\0' && type !== '7') continue

      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, data)
    } catch {
      /* 畸形条目（同名文件 / 目录冲突、权限不足）跳过，不毁掉整个安装 */
    }
  }
  return dest
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        accept: 'application/octet-stream, application/json, */*',
        'user-agent': 'wexora-plugin-market',
        ...(init.headers ?? {}),
      },
      redirect: 'follow',
    })
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError'
    throw new RpcFailure('download-failed', aborted ? '下载超时' : `下载失败：${messageOf(error)}`)
  } finally {
    clearTimeout(timer)
  }
}

async function resolveNpmTarball(name: string, version?: string): Promise<string> {
  const encoded = name.replace('/', '%2F')
  const base = `https://registry.npmjs.org/${encoded}`
  try {
    if (version !== undefined && version.trim().length > 0) {
      const response = await fetchWithTimeout(`${base}/${encodeURIComponent(version.trim())}`)
      if (!response.ok) throw new RpcFailure('download-failed', `npm 版本不存在：HTTP ${response.status}`)
      const doc = (await response.json()) as Record<string, unknown>
      const tarball = isObject(doc.dist) ? asString(doc.dist.tarball) : null
      if (tarball === null) throw new RpcFailure('download-failed', 'npm 元数据缺少 dist.tarball')
      return tarball
    }
    const response = await fetchWithTimeout(base)
    if (!response.ok) throw new RpcFailure('download-failed', `npm 包不存在：HTTP ${response.status}`)
    const doc = (await response.json()) as Record<string, unknown>
    const tags = isObject(doc['dist-tags']) ? asString(doc['dist-tags'].latest) : null
    const versions = isObject(doc.versions) ? doc.versions : {}
    const tarball =
      tags !== null && isObject(versions[tags]) && isObject(versions[tags].dist)
        ? asString(versions[tags].dist.tarball)
        : null
    if (tarball === null) throw new RpcFailure('download-failed', 'npm 元数据缺少 dist.tarball')
    return tarball
  } catch (error) {
    if (error instanceof RpcFailure) throw error
    throw new RpcFailure('download-failed', `解析 npm 包失败：${messageOf(error)}`)
  }
}

async function resolveGitHubTarball(repo: string, ref?: string): Promise<string> {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo)
  if (match === null) throw new RpcFailure('bad-request', 'repo 必须是 owner/name')
  const owner = match[1]
  const name = match[2]
  if (ref !== undefined && ref.trim().length > 0) {
    return `https://api.github.com/repos/${owner}/${name}/tarball/${encodeURIComponent(ref.trim())}`
  }
  try {
    const response = await fetchWithTimeout(`https://api.github.com/repos/${owner}/${name}`, {
      headers: { accept: 'application/vnd.github+json' },
    })
    if (response.ok) {
      const meta = (await response.json()) as Record<string, unknown>
      const branch = asString(meta.default_branch) ?? 'main'
      return `https://api.github.com/repos/${owner}/${name}/tarball/${encodeURIComponent(branch)}`
    }
  } catch {
    /* 落到 codeload 兜底 */
  }
  return `https://codeload.github.com/${owner}/${name}/tar.gz/refs/heads/main`
}

async function downloadArchive(url: string, workRoot: string, label: string): Promise<string> {
  const archiveDir = path.join(workRoot, 'archive')
  fs.mkdirSync(archiveDir, { recursive: true })
  const response = await fetchWithTimeout(url)
  if (!response.ok) throw new RpcFailure('download-failed', `${label}：HTTP ${response.status}`)
  const body = Buffer.from(await response.arrayBuffer())
  if (body.length === 0) throw new RpcFailure('download-failed', `${label}：空响应`)
  const archiveFile = path.join(archiveDir, 'download.tgz')
  fs.writeFileSync(archiveFile, body)
  return extractTarGz(archiveFile, path.join(workRoot, 'extracted'))
}

function findPackageRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir
  let entries: string[]
  try {
    entries = fs.readdirSync(dir).sort()
  } catch {
    throw new RpcFailure('bad-package', `无法读取解压目录：${dir}`)
  }
  for (const entry of entries) {
    const full = path.join(dir, entry)
    try {
      if (fs.statSync(full).isDirectory() && fs.existsSync(path.join(full, 'package.json'))) {
        return full
      }
    } catch {
      /* 跳过不可读条目 */
    }
  }
  throw new RpcFailure('bad-package', '插件包缺少 package.json')
}

/**
 * 定位包根：默认找顶层（或唯一含 package.json 的一级子目录）；GitHub 子目录
 * 安装（`owner/repo#path:/sub`）时直接进指定子目录，并校验它含 package.json。
 */
function resolvePackageDir(sourceDir: string, subdir: string | undefined): string {
  if (subdir !== undefined && subdir.trim().length > 0) {
    const safe = safeRelative(subdir)
    if (safe === null) throw new RpcFailure('bad-request', `subdir 不合法：${subdir}`)
    const full = path.join(sourceDir, safe)
    if (!isSafePluginPath(sourceDir, full) || !fs.existsSync(path.join(full, 'package.json'))) {
      throw new RpcFailure('bad-package', `子目录里没有 package.json：${subdir}`)
    }
    return full
  }
  return findPackageRoot(sourceDir)
}

/**
 * GitHub tarball 解压后总是一个顶层目录（`owner-repo-ref/`）。子目录安装
 * （`#path:/sub`）的 subdir 相对仓库根，不是解压根。
 */
function githubRepoRoot(sourceDir: string): string {
  let entries: string[]
  try {
    entries = fs.readdirSync(sourceDir)
  } catch {
    return sourceDir
  }
  const dirs = entries.filter((entry) => {
    try {
      return fs.statSync(path.join(sourceDir, entry)).isDirectory()
    } catch {
      return false
    }
  })
  return dirs.length === 1 ? path.join(sourceDir, dirs[0]) : sourceDir
}

/** 把项目根 node_modules 桥接进插件目录，让插件的裸 import 能解析到 Wexora 依赖。 */
function bridgeNodeModules(pluginsRoot: string): void {
  const target = path.join(NODE_MODULES_ROOT, 'node_modules')
  if (!fs.existsSync(target)) return
  const link = path.join(pluginsRoot, 'node_modules')
  try {
    // 已有链接可能指向旧位置（例如 dev 态指向仓库根 node_modules，换成安装版后
    // 仍留着），必须校验目标，否则插件会继续解析到不存在的依赖。
    if (fs.existsSync(link)) {
      let current: string | null = null
      try {
        current = path.resolve(pluginsRoot, fs.readlinkSync(link))
      } catch {
        current = null
      }
      if (current !== null && path.resolve(current) === path.resolve(target)) return
      try {
        fs.unlinkSync(link)
      } catch {
        try {
          fs.rmdirSync(link)
        } catch {
          /* 非链接目录：保留，交给 Node 自己解析 */
          return
        }
      }
    }
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    console.warn('[wexora-server] 插件 node_modules 桥接失败（插件可能无法解析依赖）：', messageOf(error))
  }
}

function isSafePluginPath(root: string, target: string): boolean {
  if (target.length === 0) return false
  const relative = path.relative(root, target)
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)
}

export class PluginMarketService {
  private readonly root: string
  private readonly manifestFile: string
  private readonly hostServices: PluginHostServices
  private readonly records = new Map<string, InstalledPluginRecord>()
  private readonly fibers = new Map<string, { dispose?: () => Promise<void> }[]>()
  /** 沙箱插件：plugin id → worker 宿主。 */
  private readonly sandboxes = new Map<string, PluginSandboxHost>()
  /** patch 行表（含 `dsh-base` 底层）与其逐行加载结果。 */
  private readonly table = new HostEntryTable()
  /** 最近一次 rebuildTable 的冲突/忽略项，供 UI 提示。 */
  private readonly tableIgnored: string[] = []
  private readonly rowFibers = new Map<string, { dispose?: () => Promise<void> }[]>()
  private readonly rowErrors = new Map<string, string>()
  /** 已解析出的行插件（用于多轮依赖等待重试，避免重复 import）。 */
  private readonly rowPlugins = new Map<string, any>()
  private readonly provided = new Set<string>(['logger', 'wexora'])
  private hostContext: Context | null = null
  private opening: Promise<void> = Promise.resolve()

  private constructor(root: string, manifestFile: string, hostServices: PluginHostServices) {
    this.root = root
    this.manifestFile = manifestFile
    this.hostServices = hostServices
  }

  /** 打开服务：建目录、读清单、按启用态加载 host 插件。 */
  static async open(hostServices: PluginHostServices = {}): Promise<PluginMarketService> {
    const data = ensureDataDir()
    const root = path.join(data, 'plugins')
    fs.mkdirSync(root, { recursive: true })
    bridgeNodeModules(root)
    const service = new PluginMarketService(root, path.join(data, 'plugins.json'), hostServices)
    service.loadManifest()
    service.opening = (async () => {
      // 1) 把官方的宿主服务行（`dsh-base` 的 patch）铺进行表；
      // 2) 叠加每个已启用插件自己的 patch（多层后者覆盖前者）；
      // 3) 逐行真正 import + ctx.plugin。
      await service.bootstrapHostServices()
      service.rebuildTable()
      await service.reloadAll()
      service.persist()
    })()
    await service.opening
    return service
  }

  /**
   * 装载官方的宿主服务面：把 `dsh-base` 的 `cordis.patch.yml` 铺进行表，
   * 并补一行 `dsh-fs-local`（`dsh-base` 只带 fs-sandbox，没有本地 fs 提供者）。
   *
   * 社区 bundle 插件 inject 的框架服务（skills / llm / session / fs / …）
   * 都由这些行提供；某行缺依赖时只 skip 该行，不影响其它行。
   */
  private async bootstrapHostServices(): Promise<void> {
    // 框架的 cordis Loader 服务：hmr / typert-loader 等行 inject `loader`。
    try {
      const mod = (await import('@deepseek-ai/cordis-plugin-loader')) as Record<string, unknown>
      const Loader = mod.default
      if (typeof Loader === 'function') {
        this.ensureHostContext().plugin(Loader as any, {})
        this.provided.add('loader')
        console.log('[wexora-server] 宿主服务已装载： cordis loader')
      }
    } catch (error) {
      console.warn('[wexora-server] cordis loader 服务装载失败：', messageOf(error))
    }
    const basePatch = this.readBasePatch()
    if (basePatch !== null) this.table.apply(basePatch, 'dsh-base')
    // dsh-base 没有本地 fs 提供者时补一行（重复 id 会被覆盖，无副作用）。
    this.table.apply(
      [{ id: 'wexora-fs-local', name: '@deepseek-ai/dsh-fs-local' }],
      'dsh-base',
    )
    const loaded = basePatch === null ? 0 : basePatch.length
    console.log(`[wexora-server] 宿主行表：dsh-base ${loaded} 项`)
  }

  /** 读 dsh-base 的 patch（打包后在 app.asar/node_modules 内）。 */
  private readBasePatch(): ReturnType<typeof parsePluginPatch> | null {
    const file = path.join(
      NODE_MODULES_ROOT,
      'node_modules',
      '@deepseek-ai',
      'dsh-base',
      'cordis.patch.yml',
    )
    try {
      return parsePluginPatch(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }

  /** 读某个插件的 patch 文件并解析；缺失 / 解析失败返回 null。 */
  private readRecordPatch(record: InstalledPluginRecord): ReturnType<typeof parsePluginPatch> | null {
    if (record.patch === null) return null
    const file = safeEntryPath(record.path, record.patch)
    if (file === null) return null
    try {
      return parsePluginPatch(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }

  /** 重建行表：dsh-base 底层 + 各插件 patch（按安装序，后覆盖前）。 */
  private rebuildTable(): void {
    this.table.clear()
    this.tableIgnored.length = 0
    const base = this.readBasePatch()
    if (base !== null) this.tableIgnored.push(...this.table.apply(base, 'dsh-base').ignored)
    this.tableIgnored.push(...this.table.apply([{ id: 'wexora-fs-local', name: '@deepseek-ai/dsh-fs-local' }], 'dsh-base').ignored)
    const records = [...this.records.values()].sort((a, b) =>
      a.installedAt.localeCompare(b.installedAt),
    )
    for (const record of records) {
      if (!record.enabled || !isSafePluginPath(this.root, record.path)) continue
      const entries = this.readRecordPatch(record)
      if (entries !== null) this.tableIgnored.push(...this.table.apply(entries, record.id).ignored)
    }
  }

  /** 全量重载：先卸所有行，再按行表逐行加载；无 patch 的插件走原有入口逻辑。 */
  private async reloadAll(): Promise<void> {
    for (const id of [...this.rowFibers.keys()]) await this.unloadRow(id)
    this.rowErrors.clear()
    this.rowPlugins.clear()
    for (const row of this.table.list()) {
      await this.loadRow(row)
    }
    // 依赖排序：dsh-base 的行之间也有 inject 依赖（如 tool-* 等 systemPrompt）。
    await this.retryUnmetRows()
    const records = [...this.records.values()].sort((a, b) =>
      a.installedAt.localeCompare(b.installedAt),
    )
    for (const record of records) {
      if (!record.enabled) continue
      if (!isSafePluginPath(this.root, record.path)) {
        record.status = 'missing'
        record.error = '插件目录缺失或越界'
        continue
      }
      if (record.patch !== null) {
        this.aggregateRecordStatus(record)
        continue
      }
      await this.loadHost(record)
    }
    const failedRows = [...this.rowErrors.entries()]
    if (failedRows.length > 0) {
      console.log(
        `[wexora-server] 宿主行未挂载（${failedRows.length}）：` +
          failedRows.map(([id, message]) => `${id}: ${message}`).join(' | '),
      )
    } else {
      console.log(`[wexora-server] 宿主行全部挂载（${this.table.list().length}）`)
    }
  }

  /** 把行表里属于某插件的行结果聚合成该插件的 status / error。 */
  private aggregateRecordStatus(record: InstalledPluginRecord): void {
    const rows = this.table.list().filter((row) => row.source === record.id)
    if (rows.length === 0) {
      record.status = record.client !== null ? 'client-only' : 'failed'
      record.error = record.client !== null ? null : 'bundle patch 没有可挂载的行'
      return
    }
    const errors = rows
      .map((row) => this.rowErrors.get(row.id))
      .filter((message): message is string => message !== undefined)
    const loadedCount = rows.length - errors.length
    if (loadedCount === 0) {
      record.status = 'failed'
      record.error = errors.join('；') || 'patch 行都未挂载'
    } else {
      record.status = 'loaded'
      record.error = errors.length > 0 ? `${errors.length} 行未挂载：${errors.join('；')}` : null
    }
  }

  /**
   * 行表 patch 忽略项（重复 id 覆盖、非法条目等）。UI 用它提示插件冲突，
   * 否则「我装的 patch 怎么没生效」完全无从排查。
   */
  patchWarnings(): string[] {
    return [...this.tableIgnored]
  }

  /** 清单投影（RPC list 的 value）。 */
  list(): InstalledPluginRecord[] {
    return [...this.records.values()]
      .sort((a, b) => b.installedAt.localeCompare(a.installedAt))
      .map((row) => ({
        ...row,
        config: { ...row.config },
        clientInject: [...row.clientInject],
        clientExternal: [...row.clientExternal],
      }))
  }

  async install(payload: PluginInstallPayload): Promise<InstalledPluginRecord> {
    await this.opening
    const source = payload.source
    if (source !== 'npm' && source !== 'github' && source !== 'url' && source !== 'local') {
      throw new RpcFailure('bad-request', `不支持的安装来源：${String(source)}`)
    }
    const workRoot = fs.mkdtempSync(path.join(this.root, '.install-'))
    try {
      let sourceDir: string
      let sourceRef: string | null = null
      if (source === 'local') {
        const input = asString(payload.path)
        if (input === null) throw new RpcFailure('bad-request', 'local 安装需要 path')
        let stat: fs.Stats
        try {
          stat = fs.statSync(input)
        } catch {
          throw new RpcFailure('bad-request', `路径不存在：${input}`)
        }
        sourceRef = input
        if (stat.isDirectory()) {
          sourceDir = path.join(workRoot, 'extracted')
          fs.mkdirSync(sourceDir, { recursive: true })
          fs.cpSync(input, sourceDir, { recursive: true })
        } else {
          if (input.toLowerCase().endsWith('.zip')) {
            throw new RpcFailure('bad-archive', '当前仅支持 .tar.gz / .tgz；zip 请先解压为目录')
          }
          sourceDir = extractTarGz(input, path.join(workRoot, 'extracted'))
        }
      } else if (source === 'npm') {
        const name = asString(payload.name)
        if (name === null) throw new RpcFailure('bad-request', 'npm 安装需要 name')
        sourceRef = payload.version?.trim() ? `${name}@${payload.version.trim()}` : name
        const tarball = await resolveNpmTarball(name, payload.version)
        sourceDir = await downloadArchive(tarball, workRoot, `npm ${sourceRef}`)
      } else if (source === 'github') {
        const repo = asString(payload.repo)
        if (repo === null) throw new RpcFailure('bad-request', 'github 安装需要 repo（owner/name）')
        sourceRef = payload.ref?.trim() ? `${repo}@${payload.ref.trim()}` : repo
        const tarball = await resolveGitHubTarball(repo, payload.ref)
        sourceDir = await downloadArchive(tarball, workRoot, `GitHub ${sourceRef}`)
      } else {
        const url = asString(payload.url)
        if (url === null || !/^https?:\/\//i.test(url)) {
          throw new RpcFailure('bad-request', 'url 安装需要 http(s) 地址')
        }
        sourceRef = url
        sourceDir = await downloadArchive(url, workRoot, 'URL')
      }

      const pkgDir = resolvePackageDir(
        source === 'github' ? githubRepoRoot(sourceDir) : sourceDir,
        source === 'github' ? payload.subdir : undefined,
      )
      let pkgRaw: Record<string, unknown>
      try {
        pkgRaw = JSON.parse(
          fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'),
        ) as Record<string, unknown>
      } catch (error) {
        throw new RpcFailure('bad-package', `package.json 无法解析：${messageOf(error)}`)
      }
      const manifest = readPackageManifest(pkgRaw)
      const enabled = payload.enabled !== false
      // 内容指纹：安装时算一次，之后 `pluginMarket.verify` 可复算比对。
      const integrity = hashDirectory(pkgDir)
      const expected = normalizeIntegrity(payload.integrity)
      if (expected !== null && expected !== integrity) {
        throw new RpcFailure('integrity-mismatch', `插件包完整性校验失败：期望 ${expected}，实际 ${integrity}`, {
          expected,
          actual: integrity,
        })
      }
      // 签名校验（P6-18）：提供 signature + publicKey 时验签。
      if (payload.signature !== undefined && payload.publicKey !== undefined) {
        let valid = false
        try {
          valid = crypto.verify(
            'sha256',
            Buffer.from(integrity),
            payload.publicKey,
            Buffer.from(payload.signature, 'base64'),
          )
        } catch {
          valid = false
        }
        if (!valid) {
          throw new RpcFailure('signature-invalid', '插件签名校验失败', {
            signature: payload.signature.slice(0, 16),
          })
        }
      }
      const record = buildRecord(
        manifest,
        pkgDir,
        source,
        sourceRef,
        enabled,
        integrity,
        payload.signature ?? null,
        payload.publicKey ?? null,
      )

      // 静态能力扫描：声明了具体权限的插件，不能用到未声明的高危能力。
      // 旧插件（`['*']`）只告警，避免破坏已有安装。
      const required = scanPluginSource(pkgDir, record.host ?? record.client)
      if (!record.permissions.includes('*')) {
        const missing = [...required].filter(
          (permission) => !record.permissions.includes(permission) && !record.permissions.includes('host'),
        )
        if (missing.length > 0) {
          throw new RpcFailure(
            'permission-missing',
            `插件 ${record.id} 使用了未声明的能力：${missing.join(', ')}（请在 package.json 的 wexora.permissions 中声明）`,
            { missing, permissions: record.permissions },
          )
        }
      } else if (required.size > 0) {
        console.warn(
          `[wexora-server] 插件 ${record.id} 未声明 permissions，但扫描到：${[...required].join(', ')}`,
        )
      }

      const existing = this.records.get(record.id)
      if (existing !== undefined && payload.overwrite !== true) {
        throw new RpcFailure('already-installed', `插件 ${record.id} 已安装（先卸载或使用 overwrite）`)
      }
      if (existing !== undefined) await this.uninstall(record.id)

      const dest = path.join(this.root, record.id)
      // 双保险：id 经过 sanitize，但仍确认目标目录没有越出 plugins 根，
      // 否则下面的 rmSync 可能删掉整个插件目录（甚至根目录）。
      if (!isSafePluginPath(this.root, dest)) {
        throw new RpcFailure('bad-package', `插件 id 无法作为安装目录：${record.id}`)
      }
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
      fs.mkdirSync(this.root, { recursive: true })
      fs.renameSync(pkgDir, dest)
      record.path = dest
      this.linkSelfPackage(dest, record.name)
      const previousRecord = this.records.get(record.id)
      this.records.set(record.id, record)
      this.persist()
      // 安装后按新行表全量重载（patch 覆盖语义需要重建行序）。
      this.rebuildTable()
      try {
        await this.reloadAll()
      } catch (error) {
        // 事务回滚：reload 失败时恢复安装前记录（或删除新装记录）并清掉落盘目录，
        // 避免留下「磁盘上有、运行时报错、清单说已装」的残留状态。
        if (previousRecord !== undefined) this.records.set(record.id, previousRecord)
        else this.records.delete(record.id)
        this.persist()
        this.rebuildTable()
        await this.reloadAll().catch(() => undefined)
        if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
        throw error
      }
      this.persist()
      auditLog.record({
        type: 'plugin.install',
        actor: 'user',
        target: record.id,
        outcome: 'ok',
        data: { source: record.source, version: record.version, enabled: record.enabled },
      })
      return cloneRecord(record)
    } finally {
      fs.rmSync(workRoot, { recursive: true, force: true })
    }
  }

  async uninstall(id: string): Promise<{ removed: boolean }> {
    await this.opening
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    await this.unloadHost(id)
    if (isSafePluginPath(this.root, record.path)) {
      fs.rmSync(record.path, { recursive: true, force: true })
    }
    this.records.delete(id)
    this.persist()
    this.rebuildTable()
    await this.reloadAll()
    auditLog.record({ type: 'plugin.uninstall', actor: 'user', target: id, outcome: 'ok' })
    return { removed: true }
  }

  async setEnabled(id: string, enabled: boolean): Promise<InstalledPluginRecord> {
    await this.opening
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    const previous = { enabled: record.enabled, status: record.status, error: record.error }
    record.enabled = enabled
    this.persist()
    this.rebuildTable()
    try {
      await this.reloadAll()
    } catch (error) {
      // reload 失败：恢复启用状态并重试行表，避免留下「配置说启用、运行时没加载」的半启用态。
      record.enabled = previous.enabled
      record.status = previous.status
      record.error = previous.error
      this.persist()
      this.rebuildTable()
      await this.reloadAll().catch(() => undefined)
      throw error
    }
    if (!enabled) {
      record.status = 'disabled'
      record.error = null
    }
    this.persist()
    auditLog.record({
      type: 'plugin.set-enabled',
      actor: 'user',
      target: id,
      outcome: 'ok',
      data: { enabled },
    })
    return cloneRecord(record)
  }

  /**
   * 复算已安装插件的目录指纹，与安装时记录的值比对。
   * 用于发现「装完又被改过」/ 磁盘损坏 / 手工替换文件。
   */
  verify(id: string): { ok: boolean; expected: string | null; actual: string; reason?: string } {
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    if (!isSafePluginPath(this.root, record.path) || !fs.existsSync(record.path)) {
      return { ok: false, expected: record.integrity, actual: '', reason: 'missing' }
    }
    const actual = hashDirectory(record.path)
    if (record.integrity === null) {
      return { ok: false, expected: null, actual, reason: 'no-integrity' }
    }
    return { ok: record.integrity === actual, expected: record.integrity, actual }
  }

  /** 更新插件（P6-17）：先备份旧目录，失败自动恢复。 */
  async update(id: string, version?: string): Promise<InstalledPluginRecord> {
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    const backup = `${record.path}.backup-${Date.now().toString(36)}`
    if (!isSafePluginPath(this.root, record.path) || !fs.existsSync(record.path)) {
      throw new RpcFailure('not-found', `插件目录不存在：${id}`)
    }
    fs.renameSync(record.path, backup)
    record.backupPath = backup
    this.persist()
    try {
      const entry = await this.install({
        source: record.source,
        name: record.sourceRef ?? record.name,
        ...(version === undefined ? {} : { version }),
        overwrite: true,
        enabled: record.enabled,
      })
      fs.rmSync(backup, { recursive: true, force: true })
      const updated = this.records.get(id)
      if (updated !== undefined) {
        updated.backupPath = undefined
        this.persist()
      }
      return entry
    } catch (error) {
      // 恢复旧目录。
      try {
        const current = this.records.get(id)
        if (current !== undefined && fs.existsSync(current.path)) {
          fs.rmSync(current.path, { recursive: true, force: true })
        }
        if (fs.existsSync(backup)) fs.renameSync(backup, record.path)
        record.backupPath = undefined
        this.persist()
        this.rebuildTable()
        await this.reloadAll().catch(() => undefined)
      } catch {
        /* 恢复失败时保留 backup 目录，便于人工处理 */
      }
      throw error
    }
  }

  /** 回滚到更新前的版本（P6-17）。 */
  async rollback(id: string): Promise<InstalledPluginRecord> {
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    const backup = record.backupPath
    if (backup === undefined || !fs.existsSync(backup)) {
      throw new RpcFailure('not-found', `插件 ${id} 没有可回滚的备份`)
    }
    if (fs.existsSync(record.path)) fs.rmSync(record.path, { recursive: true, force: true })
    fs.renameSync(backup, record.path)
    record.backupPath = undefined
    this.persist()
    this.rebuildTable()
    await this.reloadAll()
    return cloneRecord(record)
  }

  /** 插件安全审计（P6-18）：权限声明 / 静态扫描 / 签名。 */
  audit(id: string): {
    ok: boolean
    missing: string[]
    permissions: string[]
    integrity: string | null
    signatureValid: boolean | null
    required: string[]
  } {
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    const required = [...scanPluginSource(record.path, record.host ?? record.client)]
    const missing = required.filter(
      (permission) => !record.permissions.includes(permission) && !record.permissions.includes('host') && !record.permissions.includes('*'),
    )
    let signatureValid: boolean | null = null
    if (record.signature !== undefined && record.signature !== null && record.publicKey !== undefined && record.publicKey !== null) {
      try {
        signatureValid = crypto.verify(
          'sha256',
          Buffer.from(record.integrity ?? ''),
          record.publicKey,
          Buffer.from(record.signature, 'base64'),
        )
      } catch {
        signatureValid = false
      }
    }
    return {
      ok: missing.length === 0 && signatureValid !== false,
      missing,
      permissions: [...record.permissions],
      integrity: record.integrity,
      signatureValid,
      required,
    }
  }

  bundle(id: string): { id: string; rev: string; code: string } {
    const record = this.records.get(id)
    if (record === undefined) throw new RpcFailure('not-found', `插件未安装：${id}`)
    if (record.client === null) throw new RpcFailure('no-client', '该插件没有浏览器 bundle')
    if (!isSafePluginPath(this.root, record.path)) {
      throw new RpcFailure('not-found', '插件目录缺失或越界')
    }
    const file = safeEntryPath(record.path, record.client)
    if (file === null) throw new RpcFailure('no-client', '该插件的 client 入口路径不合法')
    let buffer: Buffer
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) throw new RpcFailure('no-client', 'client 入口不是文件')
      if (stat.size > MAX_BUNDLE_BYTES) {
        throw new RpcFailure('bundle-too-large', `client bundle 超过 ${MAX_BUNDLE_BYTES} 字节上限`)
      }
      buffer = fs.readFileSync(file)
    } catch (error) {
      if (error instanceof RpcFailure) throw error
      throw new RpcFailure('not-found', `读取 client bundle 失败：${messageOf(error)}`)
    }
    return {
      id,
      rev: crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 12),
      code: buffer.toString('utf8'),
    }
  }

  /** 关闭：拆卸 host 插件树。 */
  async dispose(): Promise<void> {
    await this.opening
    for (const id of [...this.fibers.keys()]) await this.unloadHost(id)
    for (const id of [...this.sandboxes.keys()]) await this.unloadHost(id)
    const ctx = this.hostContext
    this.hostContext = null
    if (ctx !== null) await ctx.fiber.dispose().catch(() => undefined)
  }

  private ensureHostContext(): Context {
    if (this.hostContext !== null) return this.hostContext
    const ctx = new Context()
    ctx.provide('wexora', {
      host: 'wexora',
      version: HOST_VERSION,
      dataDir: ensureDataDir(),
      pluginDir: this.root,
    })
    // 插件惯用 `ctx.logger`（cordis 惯例）。缺失时插件常把日志咽掉，
    // 排障只剩一行 status=loaded。这里给一个 console 包装。
    ctx.provide('logger', {
      info: (message: unknown, ...rest: unknown[]) => console.log(message, ...rest),
      warn: (message: unknown, ...rest: unknown[]) => console.warn(message, ...rest),
      error: (message: unknown, ...rest: unknown[]) => console.error(message, ...rest),
      debug: (message: unknown, ...rest: unknown[]) => console.debug(message, ...rest),
    })
    this.provideHostServices(ctx)
    this.hostContext = ctx
    return ctx
  }

  /**
   * 延迟回填宿主服务（sessions / settings / llm 等在 index.ts 里更晚才构造）。
   * open 阶段已 loaded 的插件不会重跑 inject 检查；下一个加载 / 启用会看到。
   */
  bindHostServices(services: PluginHostServices): void {
    Object.assign(this.hostServices, services)
    const ctx = this.hostContext
    if (ctx === null) return
    for (const [key, value] of Object.entries(services)) {
      if (value === undefined) continue
      // dsh-base 行可能已经提供了同名服务（如 settings / llm / sessions）：
      // 已存在就不要再 provide，否则 cordis 抛「service has been registered」。
      try {
        if (ctx.get(key) === undefined) ctx.provide(key, value)
      } catch {
        /* 服务名冲突 / 不可 provide：跳过，插件 inject 检查会如实报缺 */
      }
      this.provided.add(key)
    }
    // open() 阶段这些宿主服务还没就位，先前因「缺少宿主服务」失败的行要补挂；
    // 否则插件要等到下一次 enable / install 才生效（表现为「装了但没反应」）。
    if ([...this.rowErrors.values()].some((message) => message.startsWith('缺少宿主服务'))) {
      void this.retryUnmetRows().catch(() => undefined)
    }
  }

  /**
   * 重试此前因「缺少宿主服务」而跳过的行。
   * 服务由后面的行或 bindHostServices 提供后，这些行只需按缓存的插件再走一次
   * inject 检查 + ctx.plugin，不必拆掉已挂载的行。
   */
  private async retryUnmetRows(): Promise<void> {
    for (let round = 0; round < 12; round += 1) {
      const retryIds = [...this.rowErrors.entries()]
        .filter(([, message]) => message.startsWith('缺少宿主服务'))
        .map(([id]) => id)
      if (retryIds.length === 0) return
      let progressed = false
      for (const id of retryIds) {
        const row = this.table.get(id)
        const plugin = this.rowPlugins.get(id)
        if (row === undefined || plugin === undefined) continue
        const unmet = injectKeysOf(plugin.inject).filter(
          (key) => !this.serviceAvailable(this.ensureHostContext(), key),
        )
        if (unmet.length > 0) continue
        this.rowErrors.delete(id)
        await this.loadRow(row, plugin)
        progressed = true
      }
      if (!progressed) return
    }
  }

  /** 把宿主服务逐个 provide 进 host context，并登记到「已提供」集合。 */
  private provideHostServices(ctx: Context): void {
    for (const [key, value] of Object.entries(this.hostServices)) {
      if (value === undefined) continue
      ctx.provide(key, value)
      this.provided.add(key)
    }
  }

  /** 沙箱插件：在 worker 里加载 host 入口，工具/路由/事件转发回主进程。 */
  private async loadSandboxHost(record: InstalledPluginRecord): Promise<void> {
    const entry = record.host === null ? null : safeEntryPath(record.path, record.host)
    if (entry === null || !fs.existsSync(entry)) {
      record.status = 'failed'
      record.error = `沙箱 host 入口不存在或越界：${record.host ?? ''}`
      return
    }
    const allowed = allowedServices(record.permissions)
    const services =
      allowed === null
        ? [...SANDBOX_SERVICES]
        : [...allowed].filter((service) => (SANDBOX_SERVICES as readonly string[]).includes(service))
    const host = new PluginSandboxHost({
      entry,
      config: record.config,
      permissions: record.permissions,
      services,
      callService: (service, method, args) => this.callHostService(service, method, args),
      tools: this.hostServices.tools as unknown as { register(tool: ToolDefinition): void } | undefined,
      webServer: this.hostServices.webServer,
      events: this.hostServices.events,
      dataDir: ensureDataDir(),
      pluginDir: record.path,
    })
    try {
      await host.ready
      this.sandboxes.set(record.id, host)
      record.status = 'loaded'
      record.error = null
    } catch (error) {
      record.status = 'failed'
      record.error = `沙箱插件加载失败：${messageOf(error)}`
      await host.dispose().catch(() => undefined)
    }
  }

  /** 沙箱 worker 的服务 RPC：从 host context 取真实服务并调用。 */
  private async callHostService(service: string, method: string, args: unknown[]): Promise<unknown> {
    const ctx = this.ensureHostContext()
    const value = ctx.get(service)
    if (value === undefined) throw new Error(`沙箱服务不可用：${service}`)
    const fn = (value as Record<string, unknown>)[method]
    if (typeof fn !== 'function') throw new Error(`沙箱服务方法不存在：${service}.${method}`)
    return await (fn as (...input: unknown[]) => unknown).apply(value, args)
  }

  private async loadHost(record: InstalledPluginRecord): Promise<void> {
    // 有 patch 的包由行表（loadRow）驱动，这里只处理「包自带插件入口」形态。
    if (record.patch !== null) return
    if (record.host === null) {
      record.status = record.client !== null ? 'client-only' : 'failed'
      return
    }
    if (this.fibers.has(record.id) || this.sandboxes.has(record.id)) return
    if (!isSafePluginPath(this.root, record.path)) {
      record.status = 'missing'
      record.error = '插件目录缺失或越界'
      return
    }
    // 沙箱插件：worker 里加载，工具/路由/事件转发回主进程。
    if (record.sandbox || process.env.WEXORA_PLUGIN_SANDBOX === '1') {
      await this.loadSandboxHost(record)
      return
    }
    const file = safeEntryPath(record.path, record.host)
    if (file === null) {
      record.status = 'failed'
      record.error = `host 入口路径越界：${record.host}`
      return
    }
    if (!fs.existsSync(file)) {
      record.status = 'failed'
      record.error = `host 入口不存在：${record.host}`
      return
    }
    const ctx = this.ensureHostContext()
    let mod: Record<string, unknown>
    try {
      const url = `${pathToFileURL(file).href}?wexora-plugin=${encodeURIComponent(record.id)}&t=${encodeURIComponent(record.installedAt)}`
      mod = (await import(url)) as Record<string, unknown>
    } catch (error) {
      record.status = 'failed'
      record.error = `host 模块加载失败：${messageOf(error)}`
      return
    }
    const plugin = this.resolvePlugin(mod)
    if (plugin === undefined) {
      record.status = 'failed'
      record.error = 'host 入口没有 apply 导出（不是 cordis 插件 / Service）'
      return
    }
    const allowed = allowedServices(record.permissions)
    const unmet = injectKeysOf(plugin.inject).filter(
      (key) => !this.serviceAvailable(ctx, key) || (allowed !== null && !allowed.has(key)),
    )
    if (unmet.length > 0) {
      record.status = 'failed'
      record.error =
        allowed === null
          ? `缺少宿主服务：${unmet.join(', ')}`
          : `缺少宿主服务或插件权限：${unmet.join(', ')}（已声明：${record.permissions.join(', ')}）`
      return
    }
    try {
      const fiber = ctx.plugin(plugin as any, record.config ?? {}) as unknown as {
        dispose?: () => Promise<void>
      }
      this.fibers.set(record.id, [fiber])
      record.status = 'loaded'
      record.error = null
    } catch (error) {
      record.status = 'failed'
      record.error = `host 插件应用失败：${messageOf(error)}`
    }
  }

  /** 加载行表里的一行：解析模块 → 校验 inject → ctx.plugin。 */
  private async loadRow(row: LoaderRow, cachedPlugin?: any): Promise<void> {
    const ctx = this.ensureHostContext()
    const record = this.records.get(row.source)
    const baseDir = record !== undefined ? record.path : NODE_MODULES_ROOT
    const req = createRequire(path.join(baseDir, 'package.json'))
    const scope = await this.expressionScope(ctx, req, baseDir)

    if (evaluateValue(row.disabled, scope) === true) {
      this.rowErrors.delete(row.id)
      return
    }
    if (row.name.length === 0) {
      this.rowErrors.set(row.id, '行缺少 name')
      return
    }

    let plugin = cachedPlugin
    if (plugin === undefined) {
      const file = this.resolveRowModule(baseDir, record, row.name, req)
      if (file === null) {
        this.rowErrors.set(row.id, `模块无法解析（缺依赖？）：${row.name}`)
        return
      }
      let mod: Record<string, unknown>
      try {
        const url = `${pathToFileURL(file).href}?wexora-row=${encodeURIComponent(row.id)}&s=${encodeURIComponent(row.source)}`
        mod = (await import(url)) as Record<string, unknown>
      } catch (error) {
        this.rowErrors.set(row.id, `模块加载失败：${messageOf(error)}`)
        return
      }
      plugin = this.resolvePlugin(mod)
      if (plugin === undefined) {
        this.rowErrors.set(row.id, `${row.name} 没有 apply 导出（不是 cordis 插件 / Service）`)
        return
      }
      this.rowPlugins.set(row.id, plugin)
    }

    const allowed = record === undefined ? null : allowedServices(record.permissions)
    const unmet = injectKeysOf(plugin.inject).filter(
      (key) => !this.serviceAvailable(ctx, key) || (allowed !== null && !allowed.has(key)),
    )
    if (unmet.length > 0) {
      this.rowErrors.set(
        row.id,
        allowed === null
          ? `缺少宿主服务：${unmet.join(', ')}`
          : `缺少宿主服务或插件权限：${unmet.join(', ')}`,
      )
      return
    }
    if (this.rowFibers.has(row.id)) return
    try {
      const config = evaluateValue(row.config ?? {}, scope)
      const fiber = ctx.plugin(plugin as any, config) as unknown as {
        dispose?: () => Promise<void>
      }
      this.rowFibers.set(row.id, [fiber])
      this.rowErrors.delete(row.id)
    } catch (error) {
      this.rowErrors.set(row.id, `apply 失败：${messageOf(error)}`)
    }
  }

  private async unloadRow(id: string): Promise<void> {
    const fibers = this.rowFibers.get(id)
    if (fibers === undefined) return
    this.rowFibers.delete(id)
    for (const fiber of fibers) {
      try {
        await fiber.dispose?.()
      } catch {
        /* 单行拆卸失败不影响其它 */
      }
    }
  }

  /** 识别一个模块的插件形态：`{apply}`、`default.apply` 或 default 导出的 cordis Service 类。 */
  private resolvePlugin(mod: Record<string, unknown>): any {
    if (typeof mod.apply === 'function') return mod
    const d = mod.default
    if (isObject(d) && typeof (d as Record<string, unknown>).apply === 'function') return d
    if (typeof d === 'function') return d
    return undefined
  }

  /** inject 检查：服务是否已由宿主（含 dsh-base 各行）提供。 */
  private serviceAvailable(ctx: Context, key: string): boolean {
    if (key === 'logger' || this.provided.has(key)) return true
    try {
      return ctx.get(key) !== undefined
    } catch {
      return false
    }
  }

  /** patch 表达式作用域（与框架 loader 对齐，可注入 `dshHomePath` 等）。 */
  private async expressionScope(
    ctx: Context,
    req: ReturnType<typeof createRequire>,
    baseDir: string,
  ): Promise<Record<string, unknown>> {
    const scope: Record<string, unknown> = {
      process,
      require: req,
      baseUrl: pathToFileURL(baseDir).href,
      ctx,
    }
    try {
      const home = req.resolve('@deepseek-ai/dsh-home-paths')
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = (await import(`${pathToFileURL(home).href}?wexora-home=1`)) as Record<string, unknown>
      scope.dshHomePath = mod.dshHomePath
    } catch {
      /* 可选辅助 */
    }
    return scope
  }

  /** 行 name → 模块文件：插件自身（自引用）或 node_modules 解析。 */
  private resolveRowModule(
    baseDir: string,
    record: InstalledPluginRecord | undefined,
    name: string,
    req: ReturnType<typeof createRequire>,
  ): string | null {
    if (record !== undefined && (name === record.moduleId || name === record.name)) {
      // 框架的裸名解析遵循 Node 的 exports 语义：`exports["."]` 优先于 `main`。
      // 直接用 req.resolve 走同一条规则（插件目录里有自链 node_modules/<包名>），
      // 否则会取错入口 —— billion-context 的 `main` 是 CLI（dist/index.js），
      // 真正的 cordis 插件入口是 `exports["."]`（dist/agent/dsh-native.js）。
      try {
        const resolved = req.resolve(record.moduleId)
        // 只认插件目录内的解析结果：否则可能命中 Wexora 自己依赖的同名包。
        if (
          typeof resolved === 'string' &&
          resolved.length > 0 &&
          isSafePluginPath(record.path, resolved) &&
          fs.existsSync(resolved)
        ) {
          return resolved
        }
      } catch {
        /* 自链缺失 / 解析失败：落到 manifest 兜底 */
      }
      const pkgFile = path.join(record.path, 'package.json')
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as Record<string, unknown>
        const candidates: string[] = []
        const dot = isObject(pkg.exports) ? pkg.exports['.'] : undefined
        if (typeof dot === 'string') candidates.push(dot)
        if (isObject(dot)) {
          for (const condition of ['import', 'module', 'default', 'node']) {
            const candidate = dot[condition]
            if (typeof candidate === 'string') candidates.push(candidate)
          }
        }
        if (typeof pkg.main === 'string') candidates.push(pkg.main)
        candidates.push('index.js')
        for (const rel of candidates) {
          const safe = safeRelative(rel)
          if (safe === null) continue
          const full = path.join(record.path, safe)
          if (fs.existsSync(full)) return full
        }
      } catch {
        /* 清单不可读：按解析失败处理 */
      }
      return null
    }
    try {
      return req.resolve(name)
    } catch {
      return null
    }
  }

  /**
   * 在插件目录里建 `node_modules/<自身包名>` → 插件目录 的链接。
   *
   * 框架用 pnpm 把包装进 profile 的 node_modules，插件与 patch 表达式
   * （`createRequire(baseUrl).resolve(pkgName)`）都靠它解析自身。Wexora
   * 打包后项目 node_modules 在 asar 里只读，不能写；但插件目录在 userData
   * 可写，自链在这里既不碰只读区，又能让 Node 的解析规则生效。
   */
  private linkSelfPackage(pluginDir: string, name: string): void {
    const safe = safeRelative(name)
    if (safe === null) return
    const link = path.join(pluginDir, 'node_modules', safe)
    try {
      fs.mkdirSync(path.dirname(link), { recursive: true })
      if (!fs.existsSync(link)) {
        fs.symlinkSync(pluginDir, link, process.platform === 'win32' ? 'junction' : 'dir')
      }
    } catch (error) {
      console.warn('[wexora-server] 插件自身包链接失败（自引用 patch 可能不可用）：', messageOf(error))
    }
  }

  private async unloadHost(id: string): Promise<void> {
    const sandbox = this.sandboxes.get(id)
    if (sandbox !== undefined) {
      this.sandboxes.delete(id)
      await sandbox.dispose().catch(() => undefined)
    }
    const fibers = this.fibers.get(id)
    if (fibers === undefined) {
      const record = this.records.get(id)
      if (record !== undefined && record.status === 'loaded') record.status = 'disabled'
      return
    }
    this.fibers.delete(id)
    for (const fiber of fibers) {
      try {
        await fiber.dispose?.()
      } catch {
        /* 单个插件拆卸失败不影响其它 */
      }
    }
    const record = this.records.get(id)
    if (record !== undefined && record.status === 'loaded') record.status = 'disabled'
  }

  private loadManifest(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.manifestFile, 'utf8')
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!isObject(parsed) || !Array.isArray(parsed.plugins)) return
      for (const row of parsed.plugins) {
        const record = normalizeRecord(row)
        if (record !== null) this.records.set(record.id, record)
      }
    } catch {
      /* 损坏的清单视为空 */
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(
      this.manifestFile,
      JSON.stringify({ version: MANIFEST_VERSION, plugins: [...this.records.values()] }, null, 2),
      'plugins.json',
    )
  }
}

function cloneRecord(record: InstalledPluginRecord): InstalledPluginRecord {
  return {
    ...record,
    config: { ...record.config },
    clientInject: [...record.clientInject],
    clientExternal: [...record.clientExternal],
    permissions: [...record.permissions],
  }
}
