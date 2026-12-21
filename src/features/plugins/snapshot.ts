/**
 * 最小快照 store（getSnapshot / subscribe / update / set）。
 *
 * 与框架客户端 runtime 的 `createSnapshotStore` 同形：slot 的 `hooks.snapshot`
 * 只要求这两个面，本地实现避免直接打包 loader 格式的 `/client` bundle。
 * models 域也有一份相同实现，这里再留一份给插件域（两域不互相 import）。
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'

export function createSnapshotStore<T>(init: T): SnapshotStore<T> {
  let state = init
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    update: (mutator) => {
      // 浅拷贝：调用方的 mutator 只赋值顶层字段，不原地改嵌套对象。
      const draft = { ...(state as unknown as Record<string, unknown>) } as unknown as T
      mutator(draft)
      state = draft
      for (const fn of [...listeners]) fn()
    },
    set: (next) => {
      state = next
      for (const fn of [...listeners]) fn()
    },
  }
}

/** 把未知错误转成可读文本。 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
