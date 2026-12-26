/**
 * 设置面板的「问境引导」分区。
 *
 * 首次引导写的是 `wexora-onboarding` 命名空间；这里用同一套 bridge 读写，
 * 让「之后可随时修改」不只是文案。分区本身走设置面板的主题 token。
 */

import { useT , translate } from '../i18n-bridge'
import { WEXORA_ONBOARDING_NS } from './locales'
import React, { useCallback, useEffect, useState } from 'react'
import { getOnboardingBridge, type OnboardingSnapshot } from './bridge'
import './settings-section.css'

const SOUND_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'ethereal', label: 'etherealChime' },
  { id: 'soft', label: 'softTap' },
  { id: 'chord', label: 'completionChord' },
  { id: 'mute', label: 'silentMode' },
]

type Tone = 'ok' | 'error' | 'muted'

export function OnboardingSettingsSection(): React.JSX.Element {
  const tUi = useT(WEXORA_ONBOARDING_NS);
  const [snapshot, setSnapshot] = useState<OnboardingSnapshot | null>(null)
  const [address, setAddress] = useState('你')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [status, setStatus] = useState<{ tone: Tone; text: string } | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const bridge = getOnboardingBridge()
    if (bridge === undefined) {
      setLoaded(true)
      setStatus({ tone: 'error', text: translate(WEXORA_ONBOARDING_NS, 'settingsServiceIsNotReady2') })
      return
    }
    try {
      const snap = await bridge.snapshot()
      setSnapshot(snap)
      setAddress(snap.settings.address.length > 0 ? snap.settings.address : '你')
      setLoaded(true)
    } catch (cause) {
      setLoaded(true)
      const message = cause instanceof Error ? cause.message : String(cause)
      setStatus({ tone: 'error', text: message })
      throw cause
    }
  }, [])

  useEffect(() => {
    void load().catch(() => undefined)
  }, [load])

  const run = useCallback(
    async (action: () => Promise<void>, okText: string): Promise<void> => {
      setBusy(true)
      setStatus(null)
      try {
        await action()
        await load()
        setStatus({ tone: 'ok', text: okText })
      } catch (cause) {
        setStatus({ tone: 'error', text: cause instanceof Error ? cause.message : String(cause) })
      } finally {
        setBusy(false)
      }
    },
    [load],
  )

  const bridge = getOnboardingBridge()
  const settings = snapshot?.settings
  const presets = snapshot?.presets ?? []
  const workspaces = snapshot?.workspaces ?? []
  const role = settings?.defaultAgentPreset ?? 'default'
  const sound = settings?.sound ?? 'ethereal'
  const soundEnabled = settings?.soundEnabled ?? true
  const workspaceId = settings?.defaultWorkspaceId ?? ''

  const saveAddress = (): void => {
    if (bridge === undefined) return
    const value = address.trim().length > 0 ? address.trim() : '你'
    void run(async () => {
      await bridge.setAddress(value)
    }, '默认称呼已保存')
  }

  const changeRole = (id: string): void => {
    if (bridge === undefined) return
    void run(async () => {
      await bridge.setDefaultAgentPreset(id)
    }, '默认角色已更新')
  }

  const changeSound = (profile: string): void => {
    if (bridge === undefined) return
    // 从「静音」切回有声时顺手打开开关，避免用户还要再点一次。
    const enabled = profile === 'mute' ? false : sound === 'mute' ? true : soundEnabled
    void run(async () => {
      await bridge.setSound(profile, enabled)
    }, '提示音已更新')
  }

  const toggleSound = (enabled: boolean): void => {
    if (bridge === undefined) return
    void run(async () => {
      await bridge.setSound(sound, enabled)
    }, enabled ? '已开启完成提示音' : '已关闭完成提示音')
  }

  const changeWorkspace = (id: string): void => {
    if (bridge === undefined) return
    void run(async () => {
      if (id.length === 0) await bridge.setWorkspace('', false)
      else await bridge.setWorkspace(id, true)
    }, '默认工作区已更新')
  }

  const changeDirectory = (): void => {
    if (bridge === undefined) return
    void (async (): Promise<void> => {
      setBusy(true)
      setStatus(null)
      try {
        const picked = await bridge.pickDirectory(snapshot?.defaultWorkspacePath)
        if (picked === null) return
        const created = await bridge.createWorkspace(picked)
        await bridge.setWorkspace(created.workspaceId, true)
        await load()
        setStatus({ tone: 'ok', text: translate(WEXORA_ONBOARDING_NS, 'defaultWorkspaceUpdated') })
      } catch (cause) {
        setStatus({ tone: 'error', text: cause instanceof Error ? cause.message : String(cause) })
      } finally {
        setBusy(false)
      }
    })()
  }

  const rerun = (): void => {
    if (typeof window === 'undefined' || window.wexora?.resetOnboardingSeen === undefined) {
      setStatus({ tone: 'error', text: translate(WEXORA_ONBOARDING_NS, 'reRunningOnboardingIsNot') })
      return
    }
    void (async (): Promise<void> => {
      try {
        await window.wexora?.resetOnboardingSeen()
        window.location.reload()
      } catch (cause) {
        setStatus({ tone: 'error', text: cause instanceof Error ? cause.message : String(cause) })
      }
    })()
  }

  if (!loaded) {
    return (
      <div className="wx-onb-set">
        <h2 className="wx-onb-set-title">{tUi('wexoraOnboarding')}</h2>
        <p className="wx-onb-set-desc">{tUi('loadingSettings')}</p>
      </div>
    )
  }

  if (snapshot === null) {
    return (
      <div className="wx-onb-set">
        <h2 className="wx-onb-set-title">{tUi('wexoraOnboarding')}</h2>
        <p className="wx-onb-set-desc">{tUi('settingsServiceIsNotReady')}</p>
        {status !== null && (
          <div className="wx-onb-set-status" data-tone={status.tone}>
            {status.text}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="wx-onb-set">
      <h2 className="wx-onb-set-title">{tUi('wexoraOnboarding')}</h2>
      <p className="wx-onb-set-desc">
        {tUi('thesePreferencesAreAlsoUsed')}</p>

      <section className="wx-onb-set-row">
        <div className="wx-onb-set-text">
          <div className="wx-onb-set-label">{tUi('defaultName')}</div>
          <div className="wx-onb-set-hint">{tUi('wexoraAddressesYouByThis')}</div>
        </div>
        <div className="wx-onb-set-control">
          <input
            className="wx-onb-set-input"
            value={address}
            maxLength={12}
            placeholder={tUi('you')}
            aria-label={tUi('defaultName')}
            disabled={busy}
            onChange={(event) => setAddress(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') saveAddress()
            }}
          />
          <button
            type="button"
            className="wx-onb-set-btn wx-onb-set-btn-primary"
            onClick={saveAddress}
            disabled={busy}
          >
            {tUi('save')}</button>
        </div>
      </section>

      <section className="wx-onb-set-row">
        <div className="wx-onb-set-text">
          <div className="wx-onb-set-label">{tUi('defaultPersona')}</div>
          <div className="wx-onb-set-hint">{tUi('newSessionsUseThisPersona')}</div>
        </div>
        <div className="wx-onb-set-control">
          <select
            className="wx-onb-set-select"
            value={role.length > 0 ? role : 'default'}
            disabled={busy}
            onChange={(event) => changeRole(event.target.value)}
          >
            <option value="default">{tUi('defaultAssistant')}</option>
            {presets
              .filter((preset) => preset.id !== 'default')
              .map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
          </select>
        </div>
      </section>

      <section className="wx-onb-set-row">
        <div className="wx-onb-set-text">
          <div className="wx-onb-set-label">{tUi('sound')}</div>
          <div className="wx-onb-set-hint">{tUi('playASoundWhenA')}</div>
        </div>
        <div className="wx-onb-set-aside">
          <div className="wx-onb-set-control">
          <select
            className="wx-onb-set-select"
            value={sound}
            disabled={busy}
            onChange={(event) => changeSound(event.target.value)}
          >
            {SOUND_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {tUi(option.label)}
              </option>
            ))}
          </select>
            <button
              type="button"
              className="wx-onb-set-btn"
              onClick={() => bridge?.playSound(sound)}
              disabled={busy}
            >
              {tUi('previewSound')}</button>
          </div>
          <label className="wx-onb-set-toggle">
            <input
              type="checkbox"
              checked={soundEnabled}
              disabled={busy || sound === 'mute'}
              onChange={(event) => toggleSound(event.target.checked)}
            />
            {tUi('playASoundWhenTasks')}</label>
        </div>
      </section>

      <section className="wx-onb-set-row">
        <div className="wx-onb-set-text">
          <div className="wx-onb-set-label">{tUi('defaultWorkspace')}</div>
          <div className="wx-onb-set-hint">{tUi('newTasksReadFilesSave')}</div>
        </div>
        <div className="wx-onb-set-control">
          <select
            className="wx-onb-set-select"
            value={workspaceId}
            disabled={busy}
            onChange={(event) => changeWorkspace(event.target.value)}
          >
            <option value="">{tUi('notPinnedUseDefaultWorkspace')}</option>
            {workspaces.map((workspace) => (
              <option key={workspace.workspaceId} value={workspace.workspaceId}>
                {workspace.title} — {workspace.path}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="wx-onb-set-btn"
            onClick={changeDirectory}
            disabled={busy}
          >
            {tUi('changeDirectory2')}</button>
        </div>
      </section>

      <div className="wx-onb-set-footer">
        <span className="wx-onb-set-footer-note">{tUi('showTheSixStepOnboarding')}</span>
        <button type="button" className="wx-onb-set-btn" onClick={rerun}>
          {tUi('runOnboardingAgain')}</button>
      </div>

      {status !== null && (
        <div className="wx-onb-set-status" data-tone={status.tone}>
          {status.text}
        </div>
      )}
    </div>
  )
}
