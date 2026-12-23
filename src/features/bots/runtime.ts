/**
 * bot 域的运行时门面：client 插件 apply 时写入，右栏 / 其它静态组件读取。
 *
 * 与 `pages/store` 同一策略：动态 import 拆包后仍共享同一份实例。
 */
import type { BotsSectionInjected } from './client'

let current: BotsSectionInjected | undefined

export function setBotsRuntime(value: BotsSectionInjected | undefined): void {
  current = value
}

export function getBotsRuntime(): BotsSectionInjected | undefined {
  return current
}
