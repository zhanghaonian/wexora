/**
 * 数据备份 / 恢复（P0-18）。
 *
 * 备份目录：`<dataDir>/backups/<timestamp>-<rand>/`。
 * 默认备份配置、凭据、会话、工作区、技能、MCP、工作流、记忆、任务板等；
 * 插件目录默认不备份（可能很大），需要时传 `includePlugins: true`。
 *
 * 安全：
 *   - 备份 id 必须是目录名，恢复前做 `path.resolve` 前缀校验，防路径穿越；
 *   - 恢复前先自动打一份「恢复前」快照，避免误操作不可逆；
 *   - 凭据与密钥文件复制后尽量收紧为 0600（Windows 上尽力）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, ensureDataDir } from '../store/paths.js'
import { auditLog } from './audit.js'
import { resetKeyCache } from './keyring.js'

/** T-9：恢复后由主进程注入 CredentialsService.reload，避免 backup ↔ credentials 循环依赖。 */
let credentialRestorer: (() => { failedRefs: string[] }) | undefined
export function setBackupCredentialRestorer(fn: (() => { failedRefs: string[] }) | undefined): void {
  credentialRestorer = fn
}

/** 恢复后通知 MCP 服务热加载 mcp-servers.json，避免内存仍持旧配置。 */
let mcpReloader: (() => void) | undefined
export function setBackupMcpReloader(fn: (() => void) | undefined): void {
  mcpReloader = fn
}

export interface BackupSummary {
  id: string
  path: string
  label: string
  createdAt: number
  bytes: number
  files: number
  includePlugins: boolean
}

export interface BackupServiceOptions {
  /** 备份根目录；默认 `<dataDir>/backups`。 */
  root?: string
}

/** 需要备份的顶层条目（相对 dataDir）。 */
const DEFAULT_ENTRIES = [
  'settings',
  'credentials.json',
  '.credential-key',
  '.credential-key.dpapi',
  'custom-tools.json',
  'sessions.json',
  'sessions',
  'index',
  'workspaces.json',
  'agent-presets.json',
  'memory.json',
  'skills.json',
  'mcp-servers.json',
  'workflows.json',
  'workflow-runs.json',
  'tool-permissions.json',
  'tool-rules.json',
  'subagents.json',
  // bot 域（P0）：索引 + home 文件夹（SOUL / MEMORY / memory）。
  'bots.json',
  'bots',
  // bot 域（P1–P3）：工作项 / 自动化 / 连接器 / 群聊 / worker。
  'bot-items',
  'bot-automations.json',
  'bot-automation-runs',
  'bot-connectors.json',
  'bot-rooms.json',
  'bot-workers.json',
  'audit.jsonl',
] as const

const SENSITIVE = new Set(['credentials.json', '.credential-key', '.credential-key.dpapi'])
const CREDENTIAL_ENTRIES = new Set(['credentials.json', '.credential-key', '.credential-key.dpapi'])

function timestampId(): string {
  const now = new Date()
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0')
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('')
}

function safeId(id: string): string {
  const value = id.trim()
  if (!/^[0-9]{8}-[0-9]{6}(?:-[a-z0-9]{1,12})?$/.test(value)) {
    throw new Error(`非法备份 id：${id}`)
  }
  return value
}

function dirSize(dir: string): { bytes: number; files: number } {
  let bytes = 0
  let files = 0
  const walk = (current: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name)
      if (entry.isDirectory()) walk(target)
      else if (entry.isFile()) {
        try {
          bytes += fs.statSync(target).size
          files += 1
        } catch {
          /* 文件在统计时消失 */
        }
      }
    }
  }
  walk(dir)
  return { bytes, files }
}

function restrictSensitive(root: string): void {
  for (const name of SENSITIVE) {
    const target = path.join(root, name)
    try {
      if (fs.existsSync(target)) fs.chmodSync(target, 0o600)
    } catch {
      /* Windows 上 chmod 可能不支持，尽力即可 */
    }
  }
}

export class BackupService {
  private readonly root: string

  constructor(options: BackupServiceOptions = {}) {
    this.root = options.root ?? path.join(ensureDataDir(), 'backups')
  }

  /** 创建备份；返回摘要。 */
  create(options: { label?: string; includePlugins?: boolean; includeCredentials?: boolean } = {}): BackupSummary {
    const base = dataDir()
    const id = `${timestampId()}-${Math.random().toString(36).slice(2, 8)}`
    const target = path.join(this.root, id)
    fs.mkdirSync(target, { recursive: true })

    const entries: string[] = [...DEFAULT_ENTRIES].filter(
      (name) => options.includeCredentials !== false || !CREDENTIAL_ENTRIES.has(name),
    )
    if (options.includePlugins === true) entries.push('plugins')

    for (const name of entries) {
      const source = path.join(base, name)
      if (!fs.existsSync(source)) continue
      const dest = path.join(target, name)
      try {
        fs.cpSync(source, dest, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[wexora-server] 备份 ${name} 失败：`, error)
      }
    }
    restrictSensitive(target)

    const summary: BackupSummary = {
      id,
      path: target,
      label: options.label?.trim() ?? '',
      createdAt: Date.now(),
      ...dirSize(target),
      includePlugins: options.includePlugins === true,
    }
    fs.writeFileSync(path.join(target, 'backup.json'), JSON.stringify(summary, null, 2), 'utf8')
    auditLog.record({
      type: 'backup.create',
      actor: 'user',
      target: id,
      outcome: 'ok',
      data: { bytes: summary.bytes, files: summary.files, includePlugins: summary.includePlugins },
    })
    return summary
  }

  /** 列出备份（按时间倒序）。 */
  list(): { backups: BackupSummary[] } {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(this.root, { withFileTypes: true })
    } catch {
      return { backups: [] }
    }
    const backups: BackupSummary[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dir = path.join(this.root, entry.name)
      let summary: BackupSummary | undefined
      try {
        summary = JSON.parse(fs.readFileSync(path.join(dir, 'backup.json'), 'utf8')) as BackupSummary
      } catch {
        // 没有 backup.json 的旧目录：现场补一个摘要。
        const size = dirSize(dir)
        summary = {
          id: entry.name,
          path: dir,
          label: '',
          createdAt: fs.statSync(dir).mtimeMs,
          ...size,
          includePlugins: fs.existsSync(path.join(dir, 'plugins')),
        }
      }
      if (summary === undefined) continue
      backups.push(summary)
    }
    backups.sort((a, b) => b.createdAt - a.createdAt)
    return { backups }
  }

  /** 恢复备份：先打「恢复前」快照，再覆盖数据目录。 */
  restore(id: string, options: { includePlugins?: boolean; includeCredentials?: boolean } = {}): { restored: true; safety: BackupSummary } {
    const backupId = safeId(id)
    const source = path.resolve(this.root, backupId)
    if (!source.startsWith(path.resolve(this.root) + path.sep)) {
      throw new Error('备份路径越界')
    }
    if (!fs.existsSync(source)) throw new Error(`备份不存在：${backupId}`)

    // 恢复前快照：即使恢复失败，也能回到当前状态。
    const safety = this.create({ label: `before-restore-${backupId}` })

    const base = dataDir()
    const entries: string[] = [...DEFAULT_ENTRIES].filter(
      (name) => options.includeCredentials !== false || !CREDENTIAL_ENTRIES.has(name),
    )
    if (options.includePlugins === true) entries.push('plugins')

    for (const name of entries) {
      const from = path.join(source, name)
      const to = path.join(base, name)
      if (!fs.existsSync(from)) continue
      try {
        // 目录先删后拷，避免备份里删掉的文件在恢复后残留。
        if (fs.existsSync(to)) fs.rmSync(to, { recursive: true, force: true })
        fs.cpSync(from, to, { recursive: true, force: true })
      } catch (error) {
        console.warn(`[wexora-server] 恢复 ${name} 失败：`, error)
      }
    }
    restrictSensitive(base)
    mcpReloader?.()
    // T-9：恢复后清 keyring 缓存并重载凭据；解密失败显式报错（不再静默丢 Key）。
    resetKeyCache()
    if (credentialRestorer !== undefined) {
      const { failedRefs } = credentialRestorer()
      if (failedRefs.length > 0) {
        auditLog.record({
          type: 'backup.restore',
          actor: 'user',
          target: backupId,
          outcome: 'error',
          data: { safety: safety.id, failedRefs },
        })
        throw new Error(`备份恢复后 ${failedRefs.length} 项凭据解密失败：${failedRefs.join(', ')}（可能跨用户 / 跨机器恢复 DPAPI 信封）`)
      }
    }
    auditLog.record({
      type: 'backup.restore',
      actor: 'user',
      target: backupId,
      outcome: 'ok',
      data: { safety: safety.id },
    })
    return { restored: true, safety }
  }

  /** 删除备份；返回是否真的删掉。 */
  remove(id: string): { removed: boolean } {
    const backupId = safeId(id)
    const target = path.resolve(this.root, backupId)
    if (!target.startsWith(path.resolve(this.root) + path.sep)) {
      throw new Error('备份路径越界')
    }
    if (!fs.existsSync(target)) return { removed: false }
    fs.rmSync(target, { recursive: true, force: true })
    auditLog.record({ type: 'backup.remove', actor: 'user', target: backupId, outcome: 'ok' })
    return { removed: true }
  }
}
