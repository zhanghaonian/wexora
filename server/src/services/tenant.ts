/**
 * P5-7：进程级租户隔离。
 *
 * 部署形态：每个租户一个后端进程，\`WEXORA_TENANT_ID\` 选择
 * \`<dataRoot>/tenants/<id>/\` 作为数据目录。会话、预设、插件状态、审计、
 * SBOM、advisory、检查点全部落在该目录下，天然隔离；备份 / 恢复也按租户
 * 独立。
 *
 * 这不是共享进程内的行级隔离：同一进程同时服务多个租户仍未实现。
 */
import { dataDir, dataRoot, tenantId } from '../store/paths.js'

export interface TenantInfo {
  /** 'default' 表示未启用租户命名空间。 */
  tenantId: string
  isolated: boolean
  root: string
  dataDir: string
  /** 预留：配额字段，未实现时缺省。 */
  limits?: { sessions?: number; storageBytes?: number }
}

export function tenantInfo(): TenantInfo {
  const id = tenantId()
  return {
    tenantId: id ?? 'default',
    isolated: id !== undefined,
    root: dataRoot(),
    dataDir: dataDir(),
  }
}

/** 启动时校验：非法 id 直接失败，避免半启动后写到错误目录。 */
export function assertTenantId(): void {
  tenantId()
}
