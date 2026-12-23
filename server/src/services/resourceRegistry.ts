/**
 * 资源更新体系（P3-2）。
 *
 * 对齐 FastPlan 的「资源更新体系」：技能 / MCP / 插件 / 模板 / 工具统一
 * 「安装 → 回执 → 更新 → 回滚 → 卸载」。
 *
 * 回执（receipt）是**本地台账**：记录装了哪些版本、内容哈希、来源、
 * 安装时间；更新前备份，失败可回滚；导出后可回答「这台机器装了哪些版本」。
 *
 * 存储：`resource_receipts.json`（最近 500 条）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDataDir } from '../store/paths.js'
import { safeAtomicWriteFileSync } from '../utils/atomic-write.js'
import { RpcFailure } from '../rpc/protocol.js'

export type ResourceKind = 'skill' | 'mcp' | 'plugin' | 'template' | 'tool'
export type ResourceStatus = 'installed' | 'updated' | 'rolled-back' | 'removed'

export interface ResourceReceipt {
  id: string
  kind: ResourceKind
  version: string
  contentHash: string
  source: string
  installedAt: number
  updatedAt: number
  status: ResourceStatus
  /** 更新前的备份目录（回滚用）。 */
  backupPath?: string
  /** 最低客户端版本；不满足时拒绝安装。 */
  minClientVersion?: string
}

interface RegistryFile {
  receipts?: ResourceReceipt[]
}

const MAX_RECEIPTS = 500

export class ResourceRegistry {
  private readonly file = path.join(ensureDataDir(), 'resource_receipts.json')
  private receipts: ResourceReceipt[] = []

  constructor() {
    this.load()
  }

  private load(): void {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as RegistryFile
      this.receipts = Array.isArray(parsed.receipts) ? parsed.receipts : []
    } catch {
      this.receipts = []
    }
  }

  private persist(): void {
    safeAtomicWriteFileSync(
      this.file,
      JSON.stringify({ receipts: this.receipts.slice(-MAX_RECEIPTS) }, null, 2),
      'resource-receipts',
    )
  }

  /** 登记 / 更新一条回执（同 id 覆盖，保留最早 installedAt）。 */
  record(input: Omit<ResourceReceipt, 'installedAt' | 'updatedAt' | 'status'> & { status?: ResourceStatus }): ResourceReceipt {
    const existing = this.receipts.find((item) => item.id === input.id)
    const now = Date.now()
    if (existing !== undefined) {
      Object.assign(existing, input, {
        status: input.status ?? 'updated',
        installedAt: existing.installedAt,
        updatedAt: now,
      })
      this.persist()
      return { ...existing }
    }
    const receipt: ResourceReceipt = {
      ...input,
      status: input.status ?? 'installed',
      installedAt: now,
      updatedAt: now,
    }
    this.receipts.push(receipt)
    if (this.receipts.length > MAX_RECEIPTS) this.receipts = this.receipts.slice(-MAX_RECEIPTS)
    this.persist()
    return { ...receipt }
  }

  list(kind?: ResourceKind): { items: ResourceReceipt[]; total: number } {
    const items = kind === undefined ? this.receipts : this.receipts.filter((item) => item.kind === kind)
    return { items: items.map((item) => ({ ...item })), total: items.length }
  }

  get(id: string): ResourceReceipt {
    const receipt = this.receipts.find((item) => item.id === id)
    if (receipt === undefined) {
      throw new RpcFailure('resource-not-found', `resource "${id}" not found`, { resourceId: id })
    }
    return { ...receipt }
  }

  /** 回滚：把状态标成 rolled-back；备份目录由调用方恢复。 */
  rollback(id: string): { restored: boolean; receipt?: ResourceReceipt } {
    const receipt = this.receipts.find((item) => item.id === id)
    if (receipt === undefined) return { restored: false }
    receipt.status = 'rolled-back'
    receipt.updatedAt = Date.now()
    this.persist()
    return { restored: true, receipt: { ...receipt } }
  }

  remove(id: string): boolean {
    const index = this.receipts.findIndex((item) => item.id === id)
    if (index < 0) return false
    this.receipts.splice(index, 1)
    this.persist()
    return true
  }

  prune(keep = 200): { removed: number } {
    if (this.receipts.length <= keep) return { removed: 0 }
    const removeCount = this.receipts.length - keep
    this.receipts = this.receipts.slice(removeCount)
    this.persist()
    return { removed: removeCount }
  }
}
