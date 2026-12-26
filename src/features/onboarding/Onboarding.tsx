/**
 * 首次启动引导弹框（6 步）。
 *
 * 步骤：语言 → 智能体角色 → 外观 → 提示音 → 默认称呼 → 默认工作区。
 *
 * 与现有功能的关系：
 *   - 语言 / 外观直接写框架的 locale / ui-theme 服务；
 *   - 角色写 agentPreset（内置的规划顾问 / 研究助手 / 工程搭档）；
 *   - 提示音 / 称呼 / 默认工作区写 `wexora-onboarding` 设置命名空间；
 *   - 工作区复用 workspaces 服务与壳的原生目录选择框。
 *
 * 弹框 portal 到 body：框架的 Modal / OnboardingSurface 会置 `#root.inert`，
 * 放在 #root 里的弹框会被一起变灰、点不动。
 */

import { useT , translate } from '../i18n-bridge'
import { WEXORA_ONBOARDING_NS } from './locales'
import React, { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { BRAND_LOGO, BRAND_NAME_EN } from '@/brand'
import { getOnboardingBridge, type OnboardingPreset, type OnboardingWorkspace } from './bridge'
import { primeAudio } from './sound'
import './onboarding.css'

const STEPS = [
  { title: 'chooseInterfaceLanguage', subtitle: 'useWexoraInTheLanguage' },
  { title: 'chooseAgentPersona', subtitle: 'pickTheWexoraPersonaThat' },
  { title: 'chooseWexoraAppearance', subtitle: 'chooseAWorkspaceLookYou' },
  { title: 'chooseNotificationSound', subtitle: 'getASoundCueWhen' },
  { title: 'setDefaultName', subtitle: 'letWexoraCallYouBy' },
  { title: 'chooseDefaultWorkspace', subtitle: 'wexoraWillReadFilesSave' },
] as const

const LANGUAGES: Array<{ id: string; label: string; desc: string; supported: boolean }> = [
  { id: 'zh', label: '简体中文', desc: 'chineseInterfaceAndPrompts', supported: true },
  { id: 'en', label: 'English', desc: 'englishInterfaceAndPrompts', supported: true },
  { id: 'ja', label: '日本語', desc: 'japaneseInterfaceAndPrompts', supported: false },
  { id: 'ko', label: '한국어', desc: 'koreanInterfaceAndPrompts', supported: false },
  { id: 'fr', label: 'Français', desc: 'frenchInterfaceAndPrompts', supported: false },
  { id: 'de', label: 'Deutsch', desc: 'germanInterfaceAndPrompts', supported: false },
]

const ROLES: Array<{ id: string; name: string; desc: string }> = [
  { id: 'planner', name: 'planningAdvisor', desc: 'breakDownGoalsPlanApproaches' },
  { id: 'researcher', name: 'researchAssistant', desc: 'findSourcesSynthesizeEvidenceAnd' },
  { id: 'engineer', name: 'engineeringPartner', desc: 'writeCodeInvestigateIssuesAnd' },
]

const SOUNDS: Array<{ id: string; name: string; desc: string }> = [
  { id: 'ethereal', name: 'etherealChime', desc: 'aGentleBlueVioletCyan' },
  { id: 'soft', name: 'softTap', desc: 'shortAndCrispGentleReminders' },
  { id: 'chord', name: 'completionChord', desc: 'aBrightMajorChordThat' },
  { id: 'mute', name: 'silentMode', desc: 'playNoNotificationSoundsStay' },
]

const ADDRESS_CHIPS = ['你', '老师', '工程师', '伙伴']

type WorkspaceMode = 'current' | 'new' | 'later'

interface UiState {
  locale: string
  theme: string
  role: string
  sound: string
  soundEnabled: boolean
  address: string
  workspaceMode: WorkspaceMode
  workspacePath: string
  rememberWorkspace: boolean
  presets: OnboardingPreset[]
  workspaces: OnboardingWorkspace[]
  currentWorkspace?: OnboardingWorkspace
  defaultWorkspacePath: string
}

const INITIAL: UiState = {
  locale: 'zh',
  theme: 'system',
  role: 'planner',
  sound: 'ethereal',
  soundEnabled: true,
  address: '你',
  workspaceMode: 'current',
  workspacePath: '',
  rememberWorkspace: true,
  presets: [],
  workspaces: [],
  defaultWorkspacePath: '',
}

export interface OnboardingProps {
  /** 关闭（含「稍后设置」与「完成设置」）。 */
  onClose: () => void
  /** 「配置模型」→ 打开设置面板的模型页（保留给旧调用方）。 */
  onOpenSettings: () => void
}

type SetState = React.Dispatch<React.SetStateAction<UiState>>

/** 标记「已看过」。存主进程 userData，静态服务端口变化也不会丢。 */
function markSeen(): void {
  try {
    window.wexora?.setOnboardingSeen()
  } catch {
    /* 无壳（浏览器 dev）时忽略 */
  }
}

export function Onboarding(props: OnboardingProps): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  const [step, setStep] = useState(0)
  const [state, setState] = useState<UiState>(INITIAL)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [bridge, setBridge] = useState(() => getOnboardingBridge())

  // 桥由 cordis 插件在装配时挂上；弹框可能比它早一帧出现，轮询等它就绪。
  useEffect(() => {
    if (bridge !== undefined) return
    let attempts = 0
    const timer = window.setInterval(() => {
      const found = getOnboardingBridge()
      if (found !== undefined) {
        setBridge(found)
        window.clearInterval(timer)
      } else if (++attempts > 25) {
        window.clearInterval(timer)
        // 桥始终没就绪（浏览器 dev / 插件加载失败）：仍允许浏览，但不再假装已加载。
        setLoaded(true)
      }
    }, 200)
    return () => window.clearInterval(timer)
  }, [bridge])

  useEffect(() => {
    let alive = true
    // 快照 RPC 卡住时也不能把「继续」永远锁死。
    const fallback = window.setTimeout(() => {
      if (alive) setLoaded(true)
    }, 5_000)
    bridge?.snapshot().then(
      (snap) => {
        if (!alive) return
        setState((prev) => ({
          ...prev,
          locale: snap.locale,
          theme: snap.theme,
          role:
            snap.settings.defaultAgentPreset.length > 0 &&
            snap.settings.defaultAgentPreset !== 'default'
              ? snap.settings.defaultAgentPreset
              : snap.currentPreset === 'default' || snap.currentPreset.length === 0
                ? 'planner'
                : snap.currentPreset,
          sound: snap.settings.sound,
          soundEnabled: snap.settings.soundEnabled,
          address: snap.settings.address.length > 0 ? snap.settings.address : '你',
          workspaceMode: snap.currentWorkspace === undefined ? 'new' : 'current',
          workspacePath: snap.currentWorkspace?.path ?? snap.defaultWorkspacePath,
          rememberWorkspace: snap.settings.defaultWorkspaceId.length > 0,
          presets: snap.presets,
          workspaces: snap.workspaces,
          ...(snap.currentWorkspace === undefined ? {} : { currentWorkspace: snap.currentWorkspace }),
          defaultWorkspacePath: snap.defaultWorkspacePath,
        }))
        setLoaded(true)
      },
      () => {
        /* 桥不可用时保持默认值，弹框仍可浏览 */
        setLoaded(true)
      },
    )
    return () => {
      alive = false
      window.clearTimeout(fallback)
    }
  }, [bridge])

  const applyStep = useCallback(
    async (index: number): Promise<void> => {
      if (bridge === undefined) return
      if (index === 0) {
        await bridge.setLocale(state.locale)
      } else if (index === 1) {
        await bridge.selectAgentPreset(state.role)
      } else if (index === 2) {
        await bridge.setTheme(state.theme)
      } else if (index === 3) {
        await bridge.setSound(state.sound, state.soundEnabled)
      } else if (index === 4) {
        await bridge.setAddress(state.address.trim().length > 0 ? state.address.trim() : '你')
      } else if (index === 5) {
        if (state.workspaceMode === 'later') {
          await bridge.setWorkspace('', false)
          return
        }
        let workspaceId = state.workspaceMode === 'current' ? state.currentWorkspace?.workspaceId ?? '' : ''
        if (state.workspaceMode === 'new') {
          const target =
            state.workspacePath.trim().length > 0
              ? state.workspacePath.trim()
              : state.defaultWorkspacePath
          if (target.length === 0) throw new Error('请先选择或输入一个工作区目录')
          const created = await bridge.createWorkspace(target)
          workspaceId = created.workspaceId
        }
        if (workspaceId.length > 0) await bridge.setWorkspace(workspaceId, state.rememberWorkspace)
      }
    },
    [bridge, state],
  )

  const finish = useCallback((): void => {
    markSeen()
    props.onClose()
  }, [props])

  const next = useCallback(async (): Promise<void> => {
    if (busy || !loaded) return
    setBusy(true)
    setError(null)
    // 用户手势里提前唤醒音频上下文，后续任务完成提示音才不会被自动播放策略拦下。
    primeAudio()
    try {
      await applyStep(step)
      if (step < STEPS.length - 1) setStep(step + 1)
      else finish()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }, [applyStep, busy, finish, loaded, step])

  const skip = useCallback((): void => {
    markSeen()
    props.onClose()
  }, [props])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault()
        void next()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [next])

  return createPortal(
    <div className="wx-onb-overlay" role="presentation">
      <div className="wx-onb-panel" role="dialog" aria-modal="true" aria-label={tUi('wexoraInitialSetup')}>
        <header className="wx-onb-header">
          <div className="wx-onb-brand">
            <img src={BRAND_LOGO} alt="" />
            <span>{BRAND_NAME_EN.toLowerCase()}</span>
          </div>
          <button type="button" className="wx-onb-lang" onClick={() => setStep(0)}>
            <GlobeIcon />
            Language
          </button>
        </header>

        <div className="wx-onb-progress" aria-hidden="true">
          {STEPS.map((_, index) => (
            <i key={index} data-active={index === step ? '1' : '0'} />
          ))}
          <span>
            {step + 1} / {STEPS.length}
          </span>
        </div>

        <div className="wx-onb-body">
          <h1 className="wx-onb-title">{tUi(STEPS[step].title)}</h1>
          <p className="wx-onb-subtitle">{tUi(STEPS[step].subtitle)}</p>
          <div className="wx-onb-content">
            {renderStep(step, state, setState, bridge, props)}
          </div>
          {error !== null && (
            <p style={{ marginTop: 12, color: '#f87171', fontSize: 12 }}>{error}</p>
          )}
        </div>

        <footer className="wx-onb-footer">
          <button type="button" className="wx-onb-btn wx-onb-btn-ghost" onClick={skip}>
            {tUi('setUpLater')}</button>
          <div className="wx-onb-footer-right">
            {step > 0 && (
              <button
                type="button"
                className="wx-onb-btn wx-onb-btn-secondary"
                onClick={() => setStep(step - 1)}
                disabled={busy}
              >
                <ArrowLeftIcon />
                {tUi('back')}</button>
            )}
            <button
              type="button"
              className="wx-onb-btn wx-onb-btn-primary"
              onClick={() => void next()}
              disabled={busy || !loaded}
            >
              {!loaded ? tUi('loading') : busy ? tUi('processing') : step === STEPS.length - 1 ? tUi('finishSetup') : tUi('continue')}
              <span className="wx-onb-kbd">Ctrl ↵</span>
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  )
}

function renderStep(
  step: number,
  state: UiState,
  setState: SetState,
  bridge: ReturnType<typeof getOnboardingBridge>,
  props: OnboardingProps,
): React.JSX.Element {
  switch (step) {
    case 0:
      return <LanguageStep state={state} setState={setState} />
    case 1:
      return <RoleStep state={state} setState={setState} />
    case 2:
      return (
        <AppearanceStep state={state} setState={setState} />
      )
    case 3:
      return <SoundStep state={state} setState={setState} bridge={bridge} />
    case 4:
      return <AddressStep state={state} setState={setState} />
    default:
      return <WorkspaceStep state={state} setState={setState} bridge={bridge} />
  }
}

/* -------------------------------------------------------------- language */

function LanguageStep(props: { state: UiState; setState: SetState }): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  return (
    <>
      <div className="wx-onb-grid-2">
        {LANGUAGES.map((language) => (
          <button
            key={language.id}
            type="button"
            className="wx-onb-card wx-onb-lang-card"
            data-selected={props.state.locale === language.id ? '1' : '0'}
            aria-pressed={props.state.locale === language.id}
            disabled={!language.supported}
            onClick={() => props.setState((prev) => ({ ...prev, locale: language.id }))}
          >
            <span>
              <span className="wx-onb-lang-name">{language.label}</span>
              <span className="wx-onb-lang-desc">
                {language.supported ? tUi(language.desc) : tUi('comingSoon')}
              </span>
            </span>
            <Radio on={props.state.locale === language.id} />
          </button>
        ))}
      </div>
      <p className="wx-onb-note">{tUi('moreLanguagesAreOnThe')}</p>
    </>
  )
}

/* ------------------------------------------------------------------ role */

function RoleStep(props: { state: UiState; setState: SetState }): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  return (
    <>
      <div className="wx-onb-grid-3">
        {ROLES.map((role) => {
          const preset = props.state.presets.find((item) => item.id === role.id)
          return (
            <button
              key={role.id}
              type="button"
              className="wx-onb-card wx-onb-role-card"
              data-selected={props.state.role === role.id ? '1' : '0'}
              aria-pressed={props.state.role === role.id}
              onClick={() => props.setState((prev) => ({ ...prev, role: role.id }))}
            >
              <img src={BRAND_LOGO} alt="" />
              <span className="wx-onb-role-name">{preset?.name ?? tUi(role.name)}</span>
              <span className="wx-onb-role-desc">{preset?.description ?? tUi(role.desc)}</span>
              <Radio on={props.state.role === role.id} />
            </button>
          )
        })}
      </div>
      <p className="wx-onb-note">{tUi('allPersonasShareWexoraS')}</p>
    </>
  )
}

/* ------------------------------------------------------------- appearance */

const THEME_OPTIONS: Array<{ id: string; name: string; mode: 'dark' | 'light' | 'system' }> = [
  { id: 'dark', name: '问境深空', mode: 'dark' },
  { id: 'light', name: '问境晨光', mode: 'light' },
  { id: 'system', name: '跟随系统', mode: 'system' },
]

function AppearanceStep(props: {
  state: UiState
  setState: SetState
}): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  const setTheme = (id: string): void => {
    props.setState((prev) => ({ ...prev, theme: id }))
  }
  return (
    <>
      <div className="wx-onb-toolbar">
        <div className="wx-onb-segmented" role="group" aria-label={tUi('appearancePreference')}>
          <button
            type="button"
            data-active={props.state.theme === 'system' ? '1' : '0'}
            onClick={() => setTheme('system')}
          >
            {tUi('system')}</button>
          <button
            type="button"
            data-active={props.state.theme === 'dark' ? '1' : '0'}
            onClick={() => setTheme('dark')}
          >
            {tUi('dark')}</button>
          <button
            type="button"
            data-active={props.state.theme === 'light' ? '1' : '0'}
            onClick={() => setTheme('light')}
          >
            {tUi('light')}</button>
        </div>
        <div className="wx-onb-preview-switch">
          <span>{tUi('darkAppearance')}</span>
          <button type="button" title={tUi('darkAppearance')} onClick={() => setTheme('dark')}>
            <MoonIcon />
          </button>
          <button type="button" title={tUi('lightAppearance')} onClick={() => setTheme('light')}>
            <SunIcon />
          </button>
          <span>{tUi('lightAppearance')}</span>
        </div>
      </div>

      <div className="wx-onb-grid-3">
        {THEME_OPTIONS.map((option) => (
          <button
            key={option.id}
            type="button"
            className="wx-onb-card wx-onb-theme-card"
            data-selected={props.state.theme === option.id ? '1' : '0'}
            aria-pressed={props.state.theme === option.id}
            onClick={() => setTheme(option.id)}
          >
            <span className="wx-onb-theme-preview" data-mode={option.mode}>
              <span className="bar" />
              <span className="line" />
              <span className="line" />
              <span className="line" />
              <span className="line" />
            </span>
            <span className="wx-onb-theme-name">{option.name}</span>
          </button>
        ))}
      </div>
    </>
  )
}

/* ----------------------------------------------------------------- sound */

function SoundStep(props: {
  state: UiState
  setState: SetState
  bridge: ReturnType<typeof getOnboardingBridge>
}): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  const select = (id: string): void => {
    props.setState((prev) => ({
      ...prev,
      sound: id,
      soundEnabled: id === 'mute' ? false : true,
    }))
    props.bridge?.playSound(id)
  }
  return (
    <>
      <div className="wx-onb-sound-hero">
        <span className="wx-onb-sound-icon">
          <SpeakerIcon />
        </span>
        <div>
          <div className="wx-onb-sound-title">
            {tUi('defaultNotificationSound')}{props.state.soundEnabled && <span className="wx-onb-badge">{tUi('enabled')}</span>}
          </div>
          <div className="wx-onb-sound-desc">{tUi('aGentleBlueVioletCyan')}</div>
        </div>
        <div className="wx-onb-sound-actions">
          <button
            type="button"
            className="wx-onb-btn wx-onb-btn-secondary"
            onClick={() => props.bridge?.playSound(props.state.sound)}
          >
            {tUi('previewSound')}</button>
          <button
            type="button"
            className="wx-onb-btn wx-onb-btn-ghost"
            onClick={() => props.bridge?.playSound(props.state.sound)}
          >
            {tUi('replay')}</button>
        </div>
      </div>

      <div className="wx-onb-grid-4">
        {SOUNDS.map((sound) => (
          <button
            key={sound.id}
            type="button"
            className="wx-onb-card wx-onb-sound-card"
            data-selected={props.state.sound === sound.id ? '1' : '0'}
            aria-pressed={props.state.sound === sound.id}
            onClick={() => select(sound.id)}
          >
            <span className="wx-onb-wave">
              <WaveIcon />
            </span>
            <img src={BRAND_LOGO} alt="" />
            <span className="wx-onb-sound-name">{tUi(sound.name)}</span>
            <span className="wx-onb-role-desc">{tUi(sound.desc)}</span>
            <Radio on={props.state.sound === sound.id} />
          </button>
        ))}
      </div>

      <div className="wx-onb-toggle-row">
        <span>{tUi('playASoundWhenTasks')}</span>
        <Switch
          on={props.state.soundEnabled}
          disabled={props.state.sound === 'mute'}
          onChange={(on) => props.setState((prev) => ({ ...prev, soundEnabled: on }))}
        />
      </div>
      {props.state.sound === 'mute' && (
        <p className="wx-onb-note">{tUi('noNotificationSoundsPlayIn')}</p>
      )}
    </>
  )
}

/* --------------------------------------------------------------- address */

function AddressStep(props: { state: UiState; setState: SetState }): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  const display = props.state.address.trim().length > 0 ? props.state.address.trim() : '你'
  return (
    <>
      <div className="wx-onb-field-label">{tUi('defaultName')}</div>
      <div className="wx-onb-field-hint">{tUi('enterTheNameWexoraUses')}</div>
      <div className="wx-onb-input">
        <input
          value={props.state.address}
          maxLength={12}
          placeholder={tUi('you')}
          aria-label={tUi('defaultName')}
          onChange={(event) =>
            props.setState((prev) => ({ ...prev, address: event.target.value }))
          }
        />
        {props.state.address.length > 0 && (
          <button
            type="button"
            className="wx-onb-clear"
            aria-label={tUi('clear')}
            onClick={() => props.setState((prev) => ({ ...prev, address: '' }))}
          >
            ×
          </button>
        )}
      </div>

      <div className="wx-onb-chips">
        {ADDRESS_CHIPS.map((chip) => (
          <button
            key={chip}
            type="button"
            className="wx-onb-chip"
            data-active={props.state.address === chip ? '1' : '0'}
            onClick={() => props.setState((prev) => ({ ...prev, address: chip }))}
          >
            {chip}
          </button>
        ))}
      </div>

      <div className="wx-onb-preview">
        <img src={BRAND_LOGO} alt="" />
        <div className="wx-onb-bubble">{tUi('gotIt')}{display}{tUi('letSKeepExploringTogether')}</div>
      </div>
    </>
  )
}

/* ------------------------------------------------------------- workspace */

function WorkspaceStep(props: {
  state: UiState
  setState: SetState
  bridge: ReturnType<typeof getOnboardingBridge>
}): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  const path =
    props.state.workspaceMode === 'current'
      ? props.state.currentWorkspace?.path ?? props.state.defaultWorkspacePath
      : props.state.workspaceMode === 'new'
        ? props.state.workspacePath.length > 0
          ? props.state.workspacePath
          : props.state.defaultWorkspacePath
        : translate(WEXORA_ONBOARDING_NS, 'setUpLater2')

  const changeDirectory = async (): Promise<void> => {
    const bridge = props.bridge
    if (bridge === undefined) return
    try {
      const picked = await bridge.pickDirectory(
        props.state.workspacePath || props.state.defaultWorkspacePath,
      )
      if (picked === null) return
      props.setState((prev) => ({
        ...prev,
        workspaceMode: 'new',
        workspacePath: picked,
        rememberWorkspace: true,
      }))
    } catch {
      /* 目录选择被取消 / 失败：保持当前选择，不打断引导 */
    }
  }

  return (
    <>
      <div className="wx-onb-path-row">
        <span className="wx-onb-folder">
          <FolderIcon />
        </span>
        <div className="wx-onb-path-text">
          <div className="wx-onb-path">{path}</div>
          <div className="wx-onb-path-desc">
            {props.state.workspaceMode === 'current'
              ? tUi('newTasksWillReadFiles')
              : props.state.workspaceMode === 'new'
                ? tUi('directoryIsCreatedAutomaticallyIf')
                : tUi('newTasksWillUseThe')}
          </div>
        </div>
        <button
          type="button"
          className="wx-onb-btn wx-onb-btn-secondary"
          onClick={() => void changeDirectory()}
        >
          {tUi('changeDirectory')}</button>
      </div>

      <div className="wx-onb-grid-3">
        <WorkspaceCard
          selected={props.state.workspaceMode === 'current'}
          disabled={props.state.currentWorkspace === undefined}
          icon={<img src={BRAND_LOGO} alt="" />}
          name="当前项目目录"
          desc={
            props.state.currentWorkspace === undefined
              ? tUi('noCurrentProjectDirectory')
              : tUi('useTheCurrentSessionS')
          }
          onClick={() => props.setState((prev) => ({ ...prev, workspaceMode: 'current' }))}
        />
        <WorkspaceCard
          selected={props.state.workspaceMode === 'new'}
          icon={
            <span className="wx-onb-workspace-icon">
              <FolderIcon />
            </span>
          }
          name="新建专用工作区"
          desc="为这个项目单独建一个目录"
          onClick={() =>
            props.setState((prev) => ({
              ...prev,
              workspaceMode: 'new',
              // 从「当前项目目录」切过来时，默认落在 ~/Wexora/Workspace，
              // 而不是把当前目录再建一遍（create 是幂等的，会直接复用）。
              workspacePath:
                prev.workspacePath.length > 0 && prev.workspacePath !== prev.currentWorkspace?.path
                  ? prev.workspacePath
                  : prev.defaultWorkspacePath,
            }))
          }
        />
        <WorkspaceCard
          selected={props.state.workspaceMode === 'later'}
          icon={<img src={BRAND_LOGO} alt="" />}
          name="稍后手动选择"
          desc="不指定目录，稍后在设置中更改"
          onClick={() => props.setState((prev) => ({ ...prev, workspaceMode: 'later' }))}
        />
      </div>

      <div className="wx-onb-toggle-row">
        <span>{tUi('rememberThisWorkspaceForNew')}</span>
        <Switch
          on={props.state.rememberWorkspace}
          disabled={props.state.workspaceMode === 'later'}
          onChange={(on) => props.setState((prev) => ({ ...prev, rememberWorkspace: on }))}
        />
      </div>
      {props.state.workspaceMode === 'later' && (
        <p className="wx-onb-note">{tUi('newTasksWillUseThe2')}</p>
      )}
    </>
  )
}

function WorkspaceCard(props: {
  selected: boolean
  icon: React.ReactNode
  name: string
  desc: string
  onClick: () => void
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="wx-onb-card wx-onb-workspace-card"
      data-selected={props.selected ? '1' : '0'}
      aria-pressed={props.selected}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      {props.icon}
      <span className="wx-onb-workspace-name">{props.name}</span>
      <span className="wx-onb-workspace-desc">{props.desc}</span>
      <Radio on={props.selected} />
    </button>
  )
}

/* ------------------------------------------------------------ primitives */

function Radio(props: { on: boolean }): React.JSX.Element {
  return <span className="wx-onb-radio" data-on={props.on ? '1' : '0'} aria-hidden="true" />
}

function Switch(props: {
  on: boolean
  disabled?: boolean
  onChange: (on: boolean) => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="wx-onb-switch"
      data-on={props.on ? '1' : '0'}
      aria-pressed={props.on}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.on)}
    />
  )
}

/* ----------------------------------------------------------------- icons */

function GlobeIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.3 3.6 8.5S14.4 18.1 12 20.5C9.6 18.1 8.4 15.2 8.4 12S9.6 5.9 12 3.5Z" />
    </svg>
  )
}

function SpeakerIcon(): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4z" />
      <path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.6 7.6 0 0 1 0 11" />
    </svg>
  )
}

function WaveIcon(): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2" />
    </svg>
  )
}

function FolderIcon(): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
    </svg>
  )
}

function SunIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4" />
    </svg>
  )
}

function MoonIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />
    </svg>
  )
}

function ArrowLeftIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  )
}



