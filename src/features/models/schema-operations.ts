/**
 * 设置 schema 的同步操作面。
 *
 * 与 `@deepseek-ai/dsh-client-ui-settings-models` 的 schema-operations
 * 同形：把 `ctx.settingsSchema` 服务收敛成一组不透明回调，避免 React 组件拿到
 * Cordis 服务本体。全部实现转发到 `dsh-client-ui-settings` 提供的
 * `SettingsSchemaService`。
 */

import type { SettingsSchemaService } from '@deepseek-ai/dsh-client-ui-settings/client'

export type SettingsSchemaOperations = Pick<
  SettingsSchemaService,
  'rehydrate' | 'validate' | 'nodeAtPath' | 'getPath' | 'hasPath' | 'setPath' | 'deletePath'
>

export function createSettingsSchemaOperations(
  service: SettingsSchemaService,
): SettingsSchemaOperations {
  return {
    rehydrate: (serialized) => service.rehydrate(serialized),
    validate: (schema, draft) => service.validate(schema, draft),
    nodeAtPath: (root, path) => service.nodeAtPath(root, path),
    getPath: (value, path) => service.getPath(value, path),
    hasPath: (value, path) => service.hasPath(value, path),
    setPath: (root, path, value) => service.setPath(root, path, value),
    deletePath: (root, path) => service.deletePath(root, path),
  }
}
