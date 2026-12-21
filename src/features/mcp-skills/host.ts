/**
 * 「MCP 与技能」页的宿主面：MCP 服务器与本地技能目录的读写入口。
 *
 * 后端方法：
 *   - MCP：`server/src/methods.ts` 的 `mcp.*`（list / create / update /
 *     remove / test / refresh）。记录形状见 `server/src/services/mcp.ts`。
 *   - 技能目录：`skillDir.*`（list / read / remove / path / importDirs /
 *     importZips），目录见 `server/src/services/skillDir.ts`。
 *
 * 传输优先复用框架的 `connection.rpc.call('/api', …)`，没有 connection 时
 * 退回 `fetch(location.origin + '/api/<method>')`（浏览器 dev 模式）。
 */

export type McpTransport = 'stdio' | 'http'

/** 与 `server/src/services/mcp.ts` 的 `McpServerView` 同形。 */
export interface McpServerView {
  id: string
  name: string
  transport: McpTransport
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
  enabled: boolean
  /** unknown / ready / error */
  status: string
  tools: McpToolInfo[]
  last_error: string
  note: string
  category: string
  builtin: boolean
  created_at: number
  updated_at: number
  tool_count: number
}

export interface McpToolInfo {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

/** 与 `server/src/services/skillDir.ts` 的 `SkillDirectoryEntry` 同形。 */
export interface SkillDirectoryEntry {
  name: string
  description: string
  source: 'directory' | 'file'
  path: string
}

export interface SkillImportResult {
  imported: string[]
  skipped: Array<{ name: string; reason: string }>
}

export interface McpTestResult {
  ok: boolean
  server: Record<string, unknown>
  error?: string
}

export interface McpRefreshResult {
  tools: McpToolInfo[]
  count: number
}

/** 一次 RPC 调用：`method` 是 `mcp.*` / `skillDir.*` 的 wire 名。 */
export type McpSkillsCall = (method: string, payload?: unknown) => Promise<unknown>

let rpcSeq = 0

/** 裸 fetch 版 RPC（与框架的 WebApiClient 同协议）。 */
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
export function mcpSkillsCallFromConnection(connection: unknown): McpSkillsCall | null {
  const rpc = (connection as { rpc?: { call?: unknown } } | undefined)?.rpc
  if (rpc === undefined || typeof rpc.call !== 'function') return null
  const call = rpc.call.bind(rpc) as (
    channel: string,
    endpoint: string,
    payload: unknown,
  ) => Promise<{ ok?: boolean; value?: unknown; error?: { message?: string } }>
  return async (method, payload) => {
    const result = await call('/api', method, payload)
    if (result?.ok !== true) throw new Error(result?.error?.message ?? `${method} 调用失败`)
    return result.value
  }
}

/** 从 connection 服务或 location.origin 构造 caller。 */
export function mcpSkillsCallFromConnectionOrOrigin(connection: unknown): McpSkillsCall | null {
  const fromConnection = mcpSkillsCallFromConnection(connection)
  if (fromConnection !== null) return fromConnection
  const base = (connection as { api?: { resolveBase?: () => string } } | undefined)?.api
  const resolved = base?.resolveBase?.()
  const origin = resolved ?? (typeof location === 'undefined' ? '' : location.origin)
  if (origin.length === 0) return null
  return (method, payload) => rawCall(`${origin}/api`, method, payload)
}

/** 页面用到的全部宿主操作。 */
export interface McpSkillsHost {
  listMcp(): Promise<McpServerView[]>
  createMcp(input: McpCreateInput): Promise<McpServerView>
  updateMcp(id: string, patch: Partial<McpUpdatePatch>): Promise<McpServerView>
  removeMcp(id: string): Promise<void>
  testMcp(id: string): Promise<McpTestResult>
  refreshMcp(id: string): Promise<McpRefreshResult>
  listSkills(): Promise<SkillDirectoryEntry[]>
  readSkill(path: string): Promise<{ path: string; content: string }>
  deleteSkill(path: string): Promise<void>
  skillsDirectory(): Promise<string>
  /** 导入：壳侧原生选择器给路径，后端落盘。浏览器模式下返回 null。 */
  importSkills(mode: 'directory' | 'zip'): Promise<SkillImportResult | null>
  /** 在文件管理器里打开技能目录。 */
  openSkillsDirectory(): Promise<void>
}

export interface McpCreateInput {
  name: string
  transport?: string
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  enabled?: boolean
  note?: string
  /** 工具级 allowlist：空数组 = 允许全部；非空 = 只注册列表内的工具。 */
  allowedTools?: string[]
}

export interface McpUpdatePatch {
  name?: string
  transport?: string
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  enabled?: boolean
  note?: string
  allowedTools?: string[]
}

type BridgeLike = {
  pickDirectory?: (options?: { title?: string; multiSelections?: boolean }) => Promise<{ canceled: boolean; paths: string[] }>
  pickZipFile?: () => Promise<{ canceled: boolean; paths: string[] }>
  openPath?: (target: string) => Promise<boolean>
}

function desktopBridge(): BridgeLike {
  return (typeof window === 'undefined' ? undefined : window.wexora) as BridgeLike | undefined ?? {}
}

/** 组装宿主面。`call` 为 null 时所有操作都会抛「后端未就绪」。 */
export function buildMcpSkillsHost(call: McpSkillsCall | null): McpSkillsHost {
  const guard = (): McpSkillsCall => {
    if (call === null) throw new Error('backend-unavailable')
    return call
  }
  return {
    async listMcp() {
      const value = (await guard()('mcp.list', {})) as { servers?: McpServerView[] } | undefined
      return Array.isArray(value?.servers) ? value.servers : []
    },
    async createMcp(input) {
      const value = (await guard()('mcp.create', input)) as McpServerView | undefined
      if (value === undefined) throw new Error('mcp.create 未返回记录')
      return value
    },
    async updateMcp(id, patch) {
      const value = (await guard()('mcp.update', { id, patch })) as McpServerView | undefined
      if (value === undefined) throw new Error('mcp.update 未返回记录')
      return value
    },
    async removeMcp(id) {
      await guard()('mcp.remove', { id })
    },
    async testMcp(id) {
      return (await guard()('mcp.test', { id })) as McpTestResult
    },
    async refreshMcp(id) {
      return (await guard()('mcp.refresh', { id })) as McpRefreshResult
    },
    async listSkills() {
      const value = (await guard()('skillDir.list', {})) as
        | { skills?: SkillDirectoryEntry[] }
        | undefined
      return Array.isArray(value?.skills) ? value.skills : []
    },
    async readSkill(target) {
      return (await guard()('skillDir.read', { path: target })) as { path: string; content: string }
    },
    async deleteSkill(target) {
      await guard()('skillDir.remove', { path: target })
    },
    async skillsDirectory() {
      const value = (await guard()('skillDir.path', {})) as { path?: string } | undefined
      return value?.path ?? ''
    },
    async importSkills(mode) {
      const bridge = desktopBridge()
      const chosen =
        mode === 'zip'
          ? typeof bridge.pickZipFile === 'function'
            ? await bridge.pickZipFile()
            : null
          : typeof bridge.pickDirectory === 'function'
            ? await bridge.pickDirectory({ title: '导入技能文件夹', multiSelections: true })
            : null
      if (chosen === null) return null
      if (chosen.canceled || chosen.paths.length === 0) return { imported: [], skipped: [] }
      const method = mode === 'zip' ? 'skillDir.importZips' : 'skillDir.importDirs'
      return (await guard()(method, { paths: chosen.paths })) as SkillImportResult
    },
    async openSkillsDirectory() {
      const bridge = desktopBridge()
      const target = await this.skillsDirectory()
      if (typeof bridge.openPath !== 'function' || target.length === 0) return
      await bridge.openPath(target)
    },
  }
}
