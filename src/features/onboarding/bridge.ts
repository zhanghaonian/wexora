/**
 * 首次引导弹框与客户端服务之间的桥。
 *
 * 引导弹框由 `ChatDomain` 直接渲染（不在 cordis 的 React 树里），拿不到
 * locale / theme / sessions / workspaces 这些服务。`plugin.ts` 在装配时把
 * 一个最小面挂到 `window.__wexoraOnboarding`，这里只放类型和取值函数，
 * 让弹框与插件之间不互相 import 实现。
 */

export interface OnboardingPreset {
  id: string
  name: string
  description?: string
  isDefault: boolean
}

export interface OnboardingWorkspace {
  workspaceId: string
  path: string
  title: string
}

export interface OnboardingSettings {
  address: string
  sound: string
  soundEnabled: boolean
  defaultWorkspaceId: string
  defaultAgentPreset: string
}

export interface OnboardingSnapshot {
  locale: string
  locales: Array<{ id: string; label: string }>
  theme: string
  themes: Array<{ id: string; label: string }>
  presets: OnboardingPreset[]
  currentPreset: string
  settings: OnboardingSettings
  workspaces: OnboardingWorkspace[]
  currentWorkspace?: OnboardingWorkspace
  home: string
  defaultWorkspacePath: string
}

export interface WexoraOnboardingBridge {
  snapshot(): Promise<OnboardingSnapshot>
  setLocale(id: string): Promise<void>
  setTheme(id: string): Promise<void>
  selectAgentPreset(id: string): Promise<void>
  /** 只写默认角色，不改变当前会话（设置页用）。 */
  setDefaultAgentPreset(id: string): Promise<void>
  setAddress(address: string): Promise<void>
  setSound(profile: string, enabled: boolean): Promise<void>
  setWorkspace(workspaceId: string, remember: boolean): Promise<void>
  createWorkspace(path: string): Promise<OnboardingWorkspace>
  pickDirectory(defaultPath?: string): Promise<string | null>
  playSound(profile: string): void
}

declare global {
  interface Window {
    __wexoraOnboarding?: WexoraOnboardingBridge
  }
}

export function getOnboardingBridge(): WexoraOnboardingBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.__wexoraOnboarding
}
