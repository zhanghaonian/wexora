/**
 * 对话域 React 根。
 *
 * 职责很薄：
 *   1. 提供一个容器，把 `uiRenderer` 挂上去（真正的对话 UI 由
 *      dsh-client-ui-conversation / ui-layout / ui-sidebar / ... 渲染）；
 *   2. 显示装配状态与失败清单（未连宿主时框架自己渲染空状态壳）；
 *   3. 顶部应用栏与侧栏「插件 / 插件市场」入口。
 *
 * 装配逻辑在 `boot.ts`（幂等，StrictMode 安全）。
 */

import React, { useEffect, useRef, useState } from 'react'
import './wexora-tune.css'
import { bootChatDomain, type ChatDomainSession } from './boot'
import { HidePreviewBadge } from './PreviewBadge'
import { TopBar } from '@/features/topbar'
import { Onboarding } from '@/features/onboarding'
import { SidebarNav } from '@/features/sidebar-nav/SidebarNav'
import { openWexoraSettings } from '@/features/sidebar-nav/bridge'
import { openPage } from '@/features/pages/store'
import { CommandPalette } from './command-palette'
import { SessionTabs } from './session-tabs'
import { openSessionById } from './rpc-bridge'
import { LogViewer } from './log-viewer'
import { applyAppearance } from './appearance'

type Status =
  | { phase: 'booting' }
  | { phase: 'ready'; session: ChatDomainSession }
  | { phase: 'error'; message: string }

export function ChatDomain(): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [status, setStatus] = useState<Status>({ phase: 'booting' })
  const [splashDone, setSplashDone] = useState(false)
  const [onboarding, setOnboarding] = useState(false)
  const [logsOpen, setLogsOpen] = useState(false)
  const [retryKey, setRetryKey] = useState(0)

  /** 启动失败时：让主进程重新解析后端，再重新跑一遍装配。 */
  const retry = (): void => {
    window.wexora?.retryBackend()
    setStatus({ phase: 'booting' })
    setRetryKey((key) => key + 1)
  }

  useEffect(() => {
    let alive = true
    let unmount: (() => void) | undefined
    let dispose = (): void => undefined
    let off = (): void => undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    const splash = window.__wexoraSplash
    let bootDone = false
    let backendDone = false
    let splashHidden = false

    const hideSplash = (): void => {
      if (splashHidden || !alive) return
      splashHidden = true
      splash?.hide()
      setSplashDone(true)
    }
    /** 启动页只在「对话域装配完成」且「后端解析结束」之后才摘掉。 */
    const maybeHide = (): void => {
      if (bootDone && backendDone) hideSplash()
    }
    const markBackendDone = (): void => {
      backendDone = true
      splash?.setStatus('正在进入…')
      maybeHide()
    }

    splash?.setStatus('正在装配对话域…')

    bootChatDomain().then(
      (session) => {
        if (!alive || hostRef.current === null) return
        unmount = session.mount(hostRef.current)
        setStatus({ phase: 'ready', session })
        dispose = () => {
          void session.dispose()
        }
        bootDone = true
        maybeHide()
      },
      (error: unknown) => {
        if (!alive) return
        setStatus({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
        // 装配失败时启动页没有保留意义，直接露出错误。
        splashHidden = true
        splash?.hide()
      },
    )

    // 组件可能晚于后端解析挂载：先查一次；再订阅后续通知。
    // 桥调用失败（主进程处理器尚未就绪 / IPC 异常）不能变成未处理的 rejection；
    // 兜底定时器仍会摘掉启动页。
    void window.wexora?.serverInfo().then(
      (info) => {
        if (alive && info.resolved) markBackendDone()
      },
      () => {
        /* 桥失败：交给 onBackendReady 与 25s 兜底 */
      },
    )
    off = window.wexora?.onBackendReady(() => markBackendDone()) ?? ((): void => undefined)
    // 顶部「应用」菜单的「打开设置…」/「检查更新」（后者带分区名）。
    const offSettings =
      window.wexora?.onOpenSettings((section) => openWexoraSettings(section ?? '模型')) ??
      ((): void => undefined)
    // 兜底：宿主慢/失败时也不能让启动页一直挂着。
    timer = setTimeout(hideSplash, 25_000)

    return () => {
      alive = false
      off()
      offSettings()
      if (timer !== undefined) clearTimeout(timer)
      unmount?.()
      unmount = undefined
      dispose()
    }
  }, [retryKey])

  // 启动页摘掉后，第一次运行弹一次引导（标记存在主进程 userData）。
  // 还要等对话域真正 ready：否则启动页被 25s 兜底摘掉时，弹框会压在
  // 「正在装配」遮罩上，出现「弹了又像没弹」的时好时坏。
  useEffect(() => {
    if (!splashDone || status.phase !== 'ready') return
    let alive = true
    void window.wexora?.getOnboardingSeen().then(
      (seen) => {
        if (alive && !seen) setOnboarding(true)
      },
      () => {
        /* 无桥（浏览器 dev）或桥失败：不弹引导 */
      },
    )
    return () => {
      alive = false
    }
  }, [splashDone, status])

  // 外观偏好（密度 / 字号 / 代码字体）在挂载时应用一次：设置入口已并入
  // 「应用」菜单与设置页，不再在界面上留悬浮齿轮。
  useEffect(() => {
    applyAppearance()
  }, [])

  // P3-12：命令面板的「查看主进程日志」通过 window 事件打开。
  useEffect(() => {
    const open = (): void => setLogsOpen(true)
    window.addEventListener('wexora:open-logs', open)
    return () => window.removeEventListener('wexora:open-logs', open)
  }, [])

  // P3-11：多窗口。新窗口带 `?session=<id>`，装配完成后打开指定会话。
  useEffect(() => {
    if (status.phase !== 'ready') return
    const params = new URLSearchParams(window.location.search)
    const sessionId = params.get('session')
    if (sessionId === null || sessionId.length === 0) return
    // 桥在 chrome.ts 装配时注入；给一次重试窗口。
    let attempts = 0
    const timer = window.setInterval(() => {
      attempts += 1
      if (openSessionById(sessionId) || attempts >= 20) window.clearInterval(timer)
    }, 200)
    return () => window.clearInterval(timer)
  }, [status.phase])

  // 把框架的主题色回报给主进程（窗口背景 / Windows caption 按钮色）。
  // 框架的 ThemePresenter 在主题切换时写 body[data-ds-dark-theme] 与根
  // color-scheme；这里观察该属性，并读 --wx-* 的计算值（桥接 --dsw-*）。
  // 主进程不硬编码颜色，窗口 chrome 与界面同源。
  useEffect(() => {
    const report = (): void => {
      const bridge = window.wexora
      if (!bridge) return
      const styles = getComputedStyle(document.body)
      const background = styles.getPropertyValue('--wx-bg-base').trim()
      const foreground = styles.getPropertyValue('--wx-label-primary').trim()
      if (background !== '' && foreground !== '') bridge.setThemeMode({ background, foreground })
    }
    report()
    const observer = new MutationObserver(report)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
    // 框架主题可能早于本 effect 就绪；兜底再报一次。
    const timer = window.setTimeout(report, 1200)
    return () => {
      observer.disconnect()
      window.clearTimeout(timer)
    }
  }, [])

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        minHeight: 0,
        overflow: 'hidden',
        // 外壳底色走 token（桥接框架主题）：亮 / 暗 / 跟随系统整体一致，
        // 不再出现「下方界面已变暗、上方外壳仍是浅灰」的割裂。
        background: 'var(--wx-bg-base)',
        fontFamily: 'var(--wx-font-sans)',
        fontSize: 'var(--wx-text-nav)',
        lineHeight: 1.6,
      }}
    >
      {/* 顶部应用栏（第 1 条 caption + 第 2 条会话标题） */}
      <TopBar />

      {/* P3-4：会话多标签。没有打开的标签时不占高度。 */}
      <SessionTabs />

      {/* 框架的 UI renderer 挂载点：占满顶栏以下的高度 */}
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <div ref={hostRef} style={{ position: 'absolute', inset: 0, top: 0 }} />
        <SidebarNav />
        <HidePreviewBadge />
        <CommandPalette />
      </div>

      {logsOpen && <LogViewer onClose={() => setLogsOpen(false)} />}

      {onboarding && (
        <Onboarding
          onClose={() => setOnboarding(false)}
          onOpenSettings={() => openWexoraSettings('模型')}
          onBrowseThemes={() => {
            setOnboarding(false)
            openPage('plugins-market')
          }}
        />
      )}

      {status.phase === 'booting' && (
        <Overlay title="正在装配对话域…" hint="首次装配会载入 conversation / layout / sidebar / tool 等 client bundle" />
      )}

      {status.phase === 'error' && (
        <Overlay
          title="对话域装配失败"
          hint={status.message}
          tone="error"
          action={{ label: '重试后端并重新装配', onClick: () => retry() }}
        />
      )}
    </div>
  )
}

function Overlay(props: {
  title: string
  hint: string
  tone?: 'error'
  action?: { label: string; onClick: () => void }
}): React.JSX.Element {
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 30,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        textAlign: 'center',
        padding: 24,
        // 全屏 boot / error 模态：固定深色遮罩（有意不随主题），文字走反色 token。
        background: 'var(--wx-bg-mask-strong)',
        color: 'var(--wx-label-on-scrim)',
      }}
    >
      <div style={{ fontSize: 16, fontWeight: 650, color: props.tone === 'error' ? 'var(--wx-error-secondary)' : 'var(--wx-label-on-scrim)' }}>
        {props.title}
      </div>
      <div style={{ maxWidth: 560, color: 'var(--wx-label-on-scrim-secondary)', fontFamily: 'var(--wx-font-mono)', fontSize: 'var(--wx-text-caption)', lineHeight: 1.6 }}>
        {props.hint}
      </div>
      {props.action && (
        <button
          type="button"
          onClick={props.action.onClick}
          style={{
            marginTop: 12,
            padding: '8px 18px',
            border: '1px solid var(--wx-label-on-scrim-secondary)',
            borderRadius: 8,
            background: 'transparent',
            color: 'var(--wx-label-on-scrim)',
            cursor: 'pointer',
            font: 'inherit',
          }}
        >
          {props.action.label}
        </button>
      )}
    </div>
  )
}
