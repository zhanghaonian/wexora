/**
 * 顶部应用栏（对齐桌面版的形态）。
 *
 * 只一条 40px 的 caption 区：「应用」「编辑」两个原生菜单，右侧留白避开系统
 * 的最小化 / 最大化 / 关闭。刷新、设置、重新启动、关于都在「应用」菜单里
 * （见 `shell/src/menu.ts`），这里不再单绘图标 —— 与桌面版一致。
 *
 * 配色不写死：全部走 `topbar.css` 的 `--wx-*` token（桥接框架的 `--dsw-*`
 * 主题变量），亮 / 暗 / 跟随系统由框架统一驱动。
 */

import React from 'react'
import './topbar.css'
import { useT } from '@/features/i18n-bridge'
import { WEXORA_TOPBAR_NS } from './locales'

export function TopBar(): React.JSX.Element {
  const t = useT(WEXORA_TOPBAR_NS)
  const [update, setUpdate] = React.useState<WexoraUpdateState | null>(null)

  React.useEffect(() => {
    const bridge = window.wexora
    if (bridge?.getUpdateState === undefined && bridge?.onUpdateState === undefined) return undefined
    void bridge.getUpdateState?.().then(setUpdate, () => undefined)
    return bridge.onUpdateState?.(setUpdate)
  }, [])

  const openMenu = (name: 'application' | 'edit', event: React.MouseEvent): void => {
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    // 主进程菜单弹出失败（窗口已销毁等）不应变成未处理的 rejection。
    void window.wexora?.openMenu(name, rect.left, rect.bottom).catch(() => undefined)
  }

  const phase = update?.phase
  const showPill = phase === 'available' || phase === 'downloading' || phase === 'downloaded'
  const pillText = phase === 'available'
    ? t('updateAvailable', { version: update?.version ?? '' })
    : phase === 'downloading'
      ? t('updateDownloading', { percent: Math.round(update?.percent ?? 0) })
      : t('updateReady')

  const onPillClick = (): void => {
    const bridge = window.wexora
    if (bridge === undefined) return
    if (phase === 'downloaded') {
      void bridge.installUpdate().then(setUpdate, () => undefined)
      return
    }
    if (bridge.openSettings !== undefined) {
      void bridge.openSettings('system').catch(() => undefined)
    } else {
      void bridge.command('check-update').catch(() => undefined)
    }
  }

  return (
    <div style={{ flex: 'none' }}>
      <div className="wx-topbar">
        <div className="wx-topbar__drag">
          <BarButton label={t('appMenu')} onClick={(e) => void openMenu('application', e)} />
          <BarButton label={t('editMenu')} onClick={(e) => void openMenu('edit', e)} />
        </div>
        {showPill ? (
          <button
            type="button"
            className="wx-topbar__update"
            data-phase={phase}
            title={phase === 'downloaded' ? t('updateReady') : t('appMenu')}
            onClick={onPillClick}
          >
            <span className="wx-topbar__updateDot" aria-hidden="true" />
            {pillText}
          </button>
        ) : null}
      </div>
    </div>
  )
}

function BarButton(props: { label: string; onClick: (event: React.MouseEvent) => void }): React.JSX.Element {
  return (
    <button type="button" className="wx-topbar__btn" onClick={props.onClick}>
      {props.label}
    </button>
  )
}
