/**
 * pluginMarket RPC 方法装配。
 *
 * 由 `server/src/index.ts` 直接调用 `registerPluginMarketMethods(service)`，
 * 与 `methods.ts` 里的「可选模块」同一手法（`registerMethods` 是 Map.set，
 * 后注册覆盖先注册）。独立成模块是为了不让 index.ts 塞进大段 handler。
 */
import { registerMethods } from '../rpc/router.js'
import type { PluginMarketService, PluginInstallPayload } from '../services/pluginMarket.js'

export function registerPluginMarketMethods(service: PluginMarketService): void {
  registerMethods({
    'pluginMarket.list': async () => ({ entries: service.list() }),

    /** patch 冲突/忽略项：UI 提示「某些 patch 行被覆盖或未生效」。 */
    'pluginMarket.patchWarnings': async () => ({ warnings: service.patchWarnings() }),

    'pluginMarket.install': async (payload) => {
      const request = (payload ?? {}) as Partial<PluginInstallPayload>
      const source = request.source
      if (source !== 'npm' && source !== 'github' && source !== 'url' && source !== 'local') {
        throw new Error('pluginMarket.install: source 必须是 npm / github / url / local')
      }
      const entry = await service.install({
        source,
        ...(typeof request.name === 'string' ? { name: request.name } : {}),
        ...(typeof request.version === 'string' ? { version: request.version } : {}),
        ...(typeof request.repo === 'string' ? { repo: request.repo } : {}),
        ...(typeof request.subdir === 'string' ? { subdir: request.subdir } : {}),
        ...(typeof request.ref === 'string' ? { ref: request.ref } : {}),
        ...(typeof request.url === 'string' ? { url: request.url } : {}),
        ...(typeof request.path === 'string' ? { path: request.path } : {}),
        ...(request.overwrite === true ? { overwrite: true } : {}),
        ...(typeof request.enabled === 'boolean' ? { enabled: request.enabled } : {}),
        ...(typeof request.integrity === 'string' ? { integrity: request.integrity } : {}),
        // 签名 / 公钥：旧实现漏传，导致 RPC 安装的验签分支永远走不到。
        ...(typeof request.signature === 'string' ? { signature: request.signature } : {}),
        ...(typeof request.publicKey === 'string' ? { publicKey: request.publicKey } : {}),
        ...(typeof request.requestId === 'string' ? { requestId: request.requestId } : {}),
      })
      return { entry }
    },

    /** 取消进行中的安装（按 requestId；缺省时取消最早的一个）。 */
    'pluginMarket.cancel': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const requestId = typeof record.requestId === 'string' ? record.requestId : undefined
      return service.cancel(requestId)
    },

    /** 进行中的安装快照（进度轮询）。 */
    'pluginMarket.installStatus': async () => ({ installs: service.installStatus() }),

    /** 插件 web 路由快照（诊断 / UI 展示）。 */
    'pluginMarket.routes': async () => ({ routes: service.webServerRoutes() }),

    /** 读取宿主上下文里某个插件服务的状态（诊断用）。 */
    'pluginMarket.serviceStatus': async (payload) => {
      const name = typeof payload?.name === 'string' ? payload.name : ''
      return { status: name.length === 0 ? null : service.serviceStatus(name) }
    },

    'pluginMarket.uninstall': async (payload) => {
      const id = String((payload as Record<string, unknown> | null)?.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.uninstall: id is required')
      return service.uninstall(id)
    },

    'pluginMarket.setEnabled': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const id = String(record.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.setEnabled: id is required')
      return { entry: await service.setEnabled(id, record.enabled === true) }
    },

    // 更新 / 回滚（P6-17）。
    'pluginMarket.update': async (payload) => {
      const record = (payload ?? {}) as Record<string, unknown>
      const id = String(record.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.update: id is required')
      return {
        entry: await service.update(id, typeof record.version === 'string' ? record.version : undefined),
      }
    },
    'pluginMarket.rollback': async (payload) => {
      const id = String((payload as Record<string, unknown> | null)?.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.rollback: id is required')
      return { entry: await service.rollback(id) }
    },
    'pluginMarket.audit': async (payload) => {
      const id = String((payload as Record<string, unknown> | null)?.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.audit: id is required')
      return service.audit(id)
    },

    // 复算目录指纹，发现安装后被篡改 / 磁盘损坏。
    'pluginMarket.verify': async (payload) => {
      const id = String((payload as Record<string, unknown> | null)?.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.verify: id is required')
      return service.verify(id)
    },

    // 浏览器 bundle 下发：返回 loader-format 文本，前端物化进 ClientModuleSystem。
    'pluginMarket.bundle': async (payload) => {
      const id = String((payload as Record<string, unknown> | null)?.id ?? '')
      if (id.length === 0) throw new Error('pluginMarket.bundle: id is required')
      return service.bundle(id)
    },
  })
}
