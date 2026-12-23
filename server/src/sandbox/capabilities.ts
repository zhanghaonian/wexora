/**
 * 插件能力声明（P0-01）。
 *
 * 插件在 `package.json` 里声明：
 *
 * ```json
 * {
 *   "wexora": {
 *     "sandbox": true,
 *     "capabilities": {
 *       "fs": { "read": ["plugin", "workspace"], "write": ["data"] },
 *       "net": "loopback",
 *       "childProcess": false,
 *       "worker": false,
 *       "addons": false
 *     }
 *   }
 * }
 * ```
 *
 * 根的名字：`plugin` = 插件目录；`data` = Wexora 数据目录；`workspace` =
 * 默认工作区；其余按绝对路径处理。
 *
 * 兼容：没有 `capabilities` 的旧插件按 `permissions` 推导，推导不出来的
 * 一律**默认拒绝**（子进程 / worker / 原生插件 / 外网）。旧插件如果确实
 * 需要这些能力，必须显式声明，否则运行时会看到明确的拒绝错误。
 */

export interface PluginCapabilities {
  fs: { read: string[]; write: string[] }
  net: 'none' | 'loopback' | 'any'
  childProcess: boolean
  worker: boolean
  addons: boolean
}

/** 旧插件（有 `permissions: ['*']`）的兼容能力。 */
export const LEGACY_CAPABILITIES: PluginCapabilities = {
  fs: { read: ['plugin', 'data', 'workspace'], write: ['data', 'workspace'] },
  net: 'any',
  childProcess: false,
  worker: false,
  addons: false,
}

/** 最小能力：只能读插件目录、写数据目录，不能联网 / 起进程。 */
export const MINIMAL_CAPABILITIES: PluginCapabilities = {
  fs: { read: ['plugin'], write: ['data'] },
  net: 'none',
  childProcess: false,
  worker: false,
  addons: false,
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

function parseFs(value: unknown, permissions: readonly string[]): { read: string[]; write: string[] } {
  if (typeof value === 'string') {
    if (value === 'none') return { read: [], write: [] }
    if (value === 'workspace') return { read: ['workspace'], write: ['workspace'] }
    if (value === 'all') return { read: ['plugin', 'data', 'workspace'], write: ['plugin', 'data', 'workspace'] }
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return {
      read: asStringArray(record.read),
      write: asStringArray(record.write),
    }
  }
  // 没有 capabilities.fs：按 permissions 推导。
  if (permissions.includes('fs') || permissions.includes('*')) {
    return { read: ['plugin', 'data', 'workspace'], write: ['data', 'workspace'] }
  }
  return { read: ['plugin'], write: ['data'] }
}

function parseNet(value: unknown, permissions: readonly string[]): PluginCapabilities['net'] {
  if (value === 'none' || value === 'loopback' || value === 'any') return value
  if (value === true) return 'any'
  if (value === false) return 'none'
  return permissions.includes('net') || permissions.includes('*') ? 'any' : 'none'
}

/**
 * 解析 `wexora.capabilities`。`raw` 为 undefined 时按 `permissions` 推导。
 */
export function parseCapabilities(raw: unknown, permissions: readonly string[]): PluginCapabilities {
  const declared = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
  if (declared === undefined) {
    if (permissions.includes('*')) return { ...LEGACY_CAPABILITIES, fs: { ...LEGACY_CAPABILITIES.fs } }
    return {
      fs: parseFs(undefined, permissions),
      net: parseNet(undefined, permissions),
      childProcess: permissions.includes('shell'),
      worker: false,
      addons: false,
    }
  }
  return {
    fs: parseFs(declared.fs, permissions),
    net: parseNet(declared.net, permissions),
    childProcess: declared.childProcess === true,
    worker: declared.worker === true,
    addons: declared.addons === true,
  }
}

/** 能力摘要，用于日志 / 审计（不泄露路径细节）。 */
export function describeCapabilities(caps: PluginCapabilities): string {
  return [
    `fs:read=${caps.fs.read.join(',') || 'none'}`,
    `fs:write=${caps.fs.write.join(',') || 'none'}`,
    `net=${caps.net}`,
    `childProcess=${caps.childProcess ? 'yes' : 'no'}`,
    `worker=${caps.worker ? 'yes' : 'no'}`,
    `addons=${caps.addons ? 'yes' : 'no'}`,
  ].join(' ');
}
