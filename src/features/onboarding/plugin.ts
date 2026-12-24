/**
 * 首次引导弹框的 cordis 客户端插件（`@wexora/client-onboarding`）。
 *
 * 只做三件事：
 *   1. 把 locale / theme / sessions / workspaces / settingsScope 包成
 *      `window.__wexoraOnboarding`，供 `ChatDomain` 里的弹框调用；
 *   2. 订阅会话列表，在「运行中 → 空闲」的边沿按引导里选的音色播放提示音；
 *   3. 卸载时撤掉全局桥与订阅。
 *
 * 不注册任何 UI 插槽，不改变现有设置页 / 侧栏 / 会话行为。
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {
  OnboardingPreset,
  OnboardingSettings,
  OnboardingSnapshot,
  OnboardingWorkspace,
  WexoraOnboardingBridge,
} from './bridge'
import { playSoundProfile, primeAudio } from './sound'
import { OnboardingSettingsSection } from './settings-section'

export const inject = [
  'connection',
  'locale',
  'theme',
  'sessions',
  'workspaces',
  'settingsScope',
  'slots',
] as const

interface UnaryResponse<T> {
  result?: { ok?: boolean; value?: T; error?: { message?: string } }
}

interface ConnectionLike {
  api?: Record<string, any>
  rpc?: { call: (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<unknown> }
}

interface LocaleLike {
  getLocale(): { active: string; locales: Array<{ id: string; label: string }> }
  setLocale(id: string): void
}

interface ThemeLike {
  getTheme(): { preference: string; themes: Array<{ id: string }> }
  setTheme(id: string): void
}

interface SessionSummaryLike {
  running?: boolean
  agentPreset?: string
}

interface SessionsLike {
  list: {
    getSnapshot(): { current?: string; byId: Record<string, SessionSummaryLike> }
    subscribe(listener: () => void): () => void
  }
}

interface WorkspaceRecordLike extends OnboardingWorkspace {
  sessionIds?: string[]
}

interface WorkspacesLike {
  list: { getSnapshot(): { items: WorkspaceRecordLike[] } }
  create(input: { path: string }): Promise<WorkspaceRecordLike>
  pickDirectory?(): Promise<string | null>
}

interface SettingsScopeLike {
  bind(spec: { namespace: string }): {
    getSnapshot(): { value?: Partial<OnboardingSettings> }
    set(field: string, value: unknown): Promise<void>
    unset(field: string): Promise<void>
  }
}

interface SlotsLike {
  inject(slot: string, factory: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

const DEFAULT_SETTINGS: OnboardingSettings = {
  address: '你',
  sound: 'ethereal',
  soundEnabled: true,
  defaultWorkspaceId: '',
  defaultAgentPreset: '',
}

function joinPath(base: string, rest: string): string {
  if (base.length === 0) return rest
  const separator = base.includes('\\') ? '\\' : '/'
  const tail = rest.replace(/^[/\\]+/, '').replace(/[/\\]+/g, separator)
  return base.replace(/[/\\]+$/, '') + separator + tail
}

function toWorkspace(row: WorkspaceRecordLike): OnboardingWorkspace {
  return { workspaceId: row.workspaceId, path: row.path, title: row.title }
}

export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionLike | undefined
  const locale = ctx.get('locale') as LocaleLike | undefined
  const theme = ctx.get('theme') as ThemeLike | undefined
  const sessions = ctx.get('sessions') as SessionsLike | undefined
  const workspaces = ctx.get('workspaces') as WorkspacesLike | undefined
  const settingsScope = ctx.get('settingsScope') as SettingsScopeLike | undefined
  const slots = ctx.get('slots') as SlotsLike | undefined
  if (
    connection === undefined ||
    locale === undefined ||
    theme === undefined ||
    sessions === undefined ||
    workspaces === undefined ||
    settingsScope === undefined ||
    slots === undefined
  ) {
    console.warn('[wexora] onboarding: 缺少 locale / theme / sessions / workspaces / settingsScope / slots，跳过桥接')
    return
  }

  const scope = settingsScope.bind({ namespace: 'wexora-onboarding' })
  // 官方 dsh-client-ui-agent-preset 使用 agent-presets.default；旧键保留兜底，
  // 双写让官方 General 设置行与问境引导设置页看到同一个默认值。
  const presetScope = settingsScope.bind({ namespace: 'agent-presets' })
  const settings = (): OnboardingSettings => {
    const legacy = { ...DEFAULT_SETTINGS, ...(scope.getSnapshot().value ?? {}) }
    const presetValue = (presetScope.getSnapshot().value as { default?: string } | undefined)?.default
    return {
      ...legacy,
      defaultAgentPreset:
        typeof presetValue === 'string' && presetValue.length > 0
          ? presetValue
          : legacy.defaultAgentPreset,
    }
  }

  const writeDefaultPreset = async (id: string): Promise<void> => {
    await presetScope.set('default', id)
    await scope.set('defaultAgentPreset', id)
  }

  const call = async <T>(namespace: string, method: string, payload: unknown): Promise<T | undefined> => {
    const fn = connection.api?.[namespace]?.[method]
    if (typeof fn === 'function') {
      const response = (await fn(payload)) as UnaryResponse<T>
      const result = response?.result
      if (result === undefined || result.ok !== true) return undefined
      return result.value
    }
    if (typeof connection.rpc?.call === 'function') {
      const endpoint = namespace === 'agentPresets' ? 'agentPreset' : namespace
      const response = (await connection.rpc.call('/api', `${endpoint}.${method}`, payload)) as UnaryResponse<T>
      const result = response?.result
      if (result === undefined || result.ok !== true) return undefined
      return result.value
    }
    return undefined
  }

  const listPresets = async (): Promise<OnboardingPreset[]> => {
    const value = await call<{ presets?: OnboardingPreset[] }>('agentPresets', 'list', {})
    return value?.presets ?? []
  }

  const snapshot = async (): Promise<OnboardingSnapshot> => {
    const localeState = locale.getLocale()
    const themeState = theme.getTheme()
    const current = sessions.list.getSnapshot()
    const currentId = current.current
    const items = workspaces.list.getSnapshot().items ?? []
    const currentWorkspace =
      currentId === undefined ? undefined : items.find((row) => row.sessionIds?.includes(currentId))
    const host = await call<{ home?: string }>('host', 'describe', {})
    const home = host?.home ?? ''
    const currentPreset =
      (currentId === undefined ? undefined : current.byId[currentId]?.agentPreset) ??
      settings().defaultAgentPreset ??
      'default'
    return {
      locale: localeState.active,
      locales: localeState.locales,
      theme: themeState.preference,
      themes: themeState.themes.map((row) => ({
        id: row.id,
        label: row.id === 'light' ? '浅色' : row.id === 'dark' ? '深色' : row.id,
      })),
      presets: await listPresets(),
      currentPreset,
      settings: settings(),
      workspaces: items.map(toWorkspace),
      ...(currentWorkspace === undefined ? {} : { currentWorkspace: toWorkspace(currentWorkspace) }),
      home,
      defaultWorkspacePath: joinPath(home, 'Wexora/Workspace'),
    }
  }

  const selectAgentPreset = async (id: string): Promise<void> => {
    const current = sessions.list.getSnapshot().current
    if (current !== undefined) {
      await call('agentPresets', 'select', { sessionId: current, agentPreset: id })
    }
    await writeDefaultPreset(id)
  }

  const createWorkspace = async (path: string): Promise<OnboardingWorkspace> => {
    const created = await workspaces.create({ path })
    return toWorkspace(created)
  }

  const pickDirectory = async (defaultPath?: string): Promise<string | null> => {
    const bridge = typeof window === 'undefined' ? undefined : window.wexora
    if (bridge?.pickDirectory !== undefined) {
      const result = await bridge.pickDirectory({ title: '选择工作区目录', defaultPath })
      return result.canceled || result.paths.length === 0 ? null : result.paths[0] ?? null
    }
    if (typeof workspaces.pickDirectory === 'function') return workspaces.pickDirectory()
    return null
  }

  const bridge: WexoraOnboardingBridge = {
    snapshot,
    setLocale: async (id) => locale.setLocale(id),
    setTheme: async (id) => theme.setTheme(id),
    selectAgentPreset,
    setDefaultAgentPreset: writeDefaultPreset,
    setAddress: async (address) => scope.set('address', address),
    setSound: async (profile, enabled) => {
      await scope.set('sound', profile)
      await scope.set('soundEnabled', enabled)
    },
    setWorkspace: async (workspaceId, remember) => {
      if (remember) await scope.set('defaultWorkspaceId', workspaceId)
      else await scope.unset('defaultWorkspaceId')
    },
    createWorkspace,
    pickDirectory,
    playSound: (profile) => playSoundProfile(profile),
  }

  window.__wexoraOnboarding = bridge
  ctx.effect(
    () => () => {
      if (window.__wexoraOnboarding === bridge) delete window.__wexoraOnboarding
    },
    'wexora-onboarding: bridge',
  )

  // 首次用户手势里唤醒音频上下文：之后任务完成提示音才不会被自动播放策略拦下。
  const prime = (): void => {
    primeAudio()
    window.removeEventListener('pointerdown', prime)
  }
  window.addEventListener('pointerdown', prime, { once: true })
  ctx.effect(
    () => () => window.removeEventListener('pointerdown', prime),
    'wexora-onboarding: prime audio',
  )

  // 任务完成提示音：只在「运行中 → 空闲」的边沿播放一次；首次快照只记录
  // 初始状态，避免启动时把已经空闲的会话当成「刚完成」。
  let previous: Record<string, boolean> = {}
  let initialized = false
  const sync = (): void => {
    const state = sessions.list.getSnapshot()
    if (!initialized) {
      for (const [id, summary] of Object.entries(state.byId)) previous[id] = summary.running === true
      initialized = true
      return
    }
    const current = settings()
    const enabled = current.soundEnabled && current.sound !== 'mute'
    for (const [id, summary] of Object.entries(state.byId)) {
      const wasRunning = previous[id] ?? false
      const running = summary.running === true
      if (enabled && wasRunning && !running) playSoundProfile(current.sound)
      previous[id] = running
    }
  }
  const off = sessions.list.subscribe(sync)
  ctx.effect(() => off, 'wexora-onboarding: completion sound')

  // 设置面板「通用设置」里的「问境引导」行：让引导里的偏好之后可随时修改。
  // 不再单独占一个设置 tab（settings.section），改为 settings.general.item。
  slots.inject('settings.general.item', () =>
    slots.register(
      {
        name: 'settings.general.item',
        id: 'wexora-onboarding',
        order: 30,
      },
      OnboardingSettingsSection,
    ),
  )
}
