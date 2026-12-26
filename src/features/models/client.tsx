/**
 * Wexora 模型域 client 插件。
 *
 * 事实来源：`@deepseek-ai/dsh-client-ui-settings-models`（本机全局安装，
 * 未装进 Wexora）与 `@deepseek-ai/dsh-client-ui-settings-general`。这里按其
 * README.zh.md 与 lib/types 镜像同名契约：
 *   - `settings.section`（id `models`，order 10）：模型页，数据来自 llm.providers /
 *     settings.describe / credentials.describe，写入走 settings.mutate + credentials.set；
 *   - `sidebar.settings`：设置外壳（触发器 + 面板 + section 导航），内容全部由 slot 提供。
 *
 * 服务依赖与 settings-models 的 client bundle 一致：
 *   inject = ["slots","locale","connection","remote","settingsScope","settingsSchema"]
 *
 * 注意：`settings.trigger` / `settings.header` / `settings.close` 三个 single slot
 * 由本外壳的 children 声明（框架中由缺失的 ui-settings-general 声明）。若将来安装
 * 了 ui-settings-general，它的同名声明会与本外壳冲突，届时应改为只注册 models
 * section，把外壳交还给它。
 */

import type { ReactNode } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import { ModelsSection, type ModelsSectionInjected, type ModelsTranslate } from './ModelsSection'
import { SettingsShell, createSectionsSource } from './SettingsShell'
import { ModelsSettingsStore } from './store'
import { createSettingsSchemaOperations } from './schema-operations'
import { en, MODELS_NS, zh } from './locales'

/** cordis fiber inject：目标 slot 由 ui-settings / ui-sidebar 声明。 */
export const inject = [
  'slots',
  'locale',
  'connection',
  'remote',
  'settingsScope',
  'settingsSchema',
]

export function apply(ctx: ClientContext): void {
  // 上游 `@deepseek-ai/dsh-client-ui-settings-models` 已把 `settings.models`
  // 合并进 `LocaleNamespaceMap`，键域是它自己那份词典；Wexora 这份镜像词典的
  // 键集与之不同（多出 default/defaultSet/defaultFailed/protocol 等），同一个
  // 命名空间无法再次合并，所以 register 走非类型化重载（下面 bind 同理）。
  ctx.effect(() => {
    const offZh = ctx.locale.register(MODELS_NS, 'zh', zh)
    const offEn = ctx.locale.register(MODELS_NS, 'en', en)
    return () => {
      offZh()
      offEn()
    }
  }, 'wexora-models: copy dictionaries')
  // `bind` 的泛型重载会把键域钉在上游那份词典上；先退到 string 形参走非类型化
  // 重载，再交给本地 `ModelsTranslate`（键域 = 本地 `ModelsKey`）收窄。
  const modelsNs: string = MODELS_NS
  const t: ModelsTranslate = ctx.locale.bind(modelsNs)

  const connection = ctx.get('connection')
  const schema = createSettingsSchemaOperations(ctx.settingsSchema)
  const controller = new ModelsSettingsStore(connection.api, schema, ctx.settingsScope.describe())

  // 外部 settings.yaml 编辑、第二个标签页、提供方拓扑变化都经推送给出，无需轮询。
  ctx.effect(() => {
    const refresh = (): void => {
      if (controller.store.getSnapshot().status !== 'idle') void controller.load()
    }
    const remote = ctx.remote as unknown as {
      $on: (event: string, fn: () => void) => () => void
    }
    const disposers = [
      remote.$on('settings/document-updated', refresh),
      remote.$on('credentials/reference-updated', refresh),
      remote.$on('llm/adapters-updated', refresh),
      ctx.on('connection/reset', refresh),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'wexora-models: pushed invalidations')

  const injected = (): ModelsSectionInjected => ({
    controller,
    hooks: { snapshot: controller.store },
    api: connection.api,
    schema,
    t,
  })

  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'models',
        order: 10,
        label: () => t('nav'),
        inject: injected,
      },
      ModelsSection,
    ),
  )

  ctx.slots.inject('sidebar.settings', () =>
    ctx.slots.register(
      {
        name: 'sidebar.settings',
        children: {
          'settings.trigger': { kind: 'single', scope: 'root' },
          'settings.header': { kind: 'single', scope: 'root' },
          'settings.close': { kind: 'single', scope: 'root' },
          'settings.section': { kind: 'list', scope: 'root' },
        },
        inject: () => ({ hooks: { sections: createSectionsSource(ctx) } }),
      },
      SettingsShell,
    ),
  )

  ctx.slots.inject('settings.trigger', () =>
    ctx.slots.register({ name: 'settings.trigger' }, TriggerContent),
  )
  ctx.slots.inject('settings.header', () =>
    ctx.slots.register({ name: 'settings.header' }, HeaderContent),
  )
  ctx.slots.inject('settings.close', () =>
    ctx.slots.register({ name: 'settings.close' }, CloseContent),
  )
}

function TriggerContent(): ReactNode {
  return <>设置</>
}

function HeaderContent(): ReactNode {
  return <>设置</>
}

function CloseContent(): ReactNode {
  return <>关闭</>
}
