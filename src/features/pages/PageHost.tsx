/**
 * 页面宿主（挂在框架布局的 `shell.overlay` 上）。
 *
 * 有页面时只铺满**右侧对话区**（布局的 centerCol），侧栏与详情列仍在 ——
 * 这是桌面版点侧栏「智能体 / 机器人 / MCP 与技能」的效果：内容直接落在
 * 左侧栏右边，不跳页、没有额外的页面外壳（页标题 / 刷新等由各页自己画，
 * 与桌面版一致）。
 *
 * `shell.overlay` 是绝对定位、`pointer-events:none` 的全局层，其直接子节点
 * `pointer-events:auto`。所以这里按 centerCol 的实测量裁 box：盒子只盖住对话区，
 * 侧栏依旧可点。centerCol 的宽高会随侧栏折叠 / 详情列开关变化，用
 * ResizeObserver 跟着量。
 */

import React, { useEffect, useState, useSyncExternalStore } from 'react'
import { getPage, getPageTabRequest, subscribePage } from './store'
import { McpSkillsSection , McpSkillsSectionInjected } from '@/features/mcp-skills/McpSkillsSection'
import { AgentSection , AgentSectionInjected } from '@/features/agent/AgentSection'
import { BotsPage } from '@/features/bots/BotsPage'
import type { BotsSectionInjected } from '@/features/bots/client'

export interface PageHostProps {
  agent: AgentSectionInjected
  mcpSkills: McpSkillsSectionInjected
  bots: BotsSectionInjected
}

interface Box {
  left: number
  top: number
  width: number
  height: number
}

/**
 * 量出布局 centerCol 相对于 overlay 层的盒子；拿不到就退回整层。
 *
 * centerCol 与 overlayLayer 是 `frame` 的**兄弟**（不是父子），所以要分别按
 * 文档查，再用两个 rect 的差算偏移 —— 从 layer 里 querySelector 是找不到的。
 */
function measureConversation(): Box {
  const layer = document.querySelector('[data-shell-overlay], [class*="overlayLayer"]')
  const center = document.querySelector('[class*="centerCol"]')
  if (layer === null || center === null) return { left: 0, top: 0, width: 0, height: 0 }
  const layerRect = layer.getBoundingClientRect()
  const centerRect = center.getBoundingClientRect()
  return {
    left: Math.max(0, centerRect.left - layerRect.left),
    top: Math.max(0, centerRect.top - layerRect.top),
    width: Math.max(0, centerRect.width),
    height: Math.max(0, centerRect.height),
  }
}

function rightInset(): number {
  const layer = document.querySelector('[data-shell-overlay], [class*="overlayLayer"]')
  const center = document.querySelector('[class*="centerCol"]')
  if (layer === null || center === null) return 280
  const w = layer.getBoundingClientRect().right - center.getBoundingClientRect().right
  return Math.max(0, Math.round(w))
}

export function PageHost(props: PageHostProps): React.JSX.Element | null {
  const page = useSyncExternalStore(subscribePage, getPage, getPage)
  const tabRequest = useSyncExternalStore(subscribePage, getPageTabRequest, getPageTabRequest)
  const [box, setBox] = useState<Box>(() => measureConversation())

  useEffect(() => {
    const update = (): void => setBox((previous) => {
      const next = measureConversation()
      // 值没变就不触发渲染：聊天流式输出期间 PageHost 不该跟着重渲染。
      return previous.left === next.left && previous.top === next.top &&
        previous.width === next.width && previous.height === next.height ? previous : next
    })
    update()
    // centerCol 的宽高随侧栏折叠 / 详情列开关变化；窗口缩放走 resize。
    const observer = new ResizeObserver(update)
    const layer = document.querySelector('[class*="overlayLayer"]')
    const center = document.querySelector('[class*="centerCol"]')
    if (center !== null) observer.observe(center)
    if (layer !== null) observer.observe(layer)
    else observer.observe(document.body)
    window.addEventListener('resize', update)
    // 框架布局节点可能替换或晚到：用短轮询确保切换到新节点后继续监听。
    let attempts = 0
    const timer = window.setInterval(() => {
      attempts += 1
      const c = document.querySelector('[class*="centerCol"]')
      const l = document.querySelector('[class*="overlayLayer"]')
      if (c !== null && l !== null) {
        observer.disconnect()
        observer.observe(c)
        observer.observe(l)
        update()
        window.clearInterval(timer)
      } else if (attempts >= 25) {
        window.clearInterval(timer)
      }
    }, 200)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', update)
      window.clearInterval(timer)
    }
  }, [page])

  if (page === null) return null

  const measurable = box.width > 0 && box.height > 0
  const useViewportFallback = !measurable
  // MCP 与技能页自己管滚动：页头 / 标签 / 工具栏固定，只有卡片网格滚动。
  // 其余页面仍是整页滚动（保持原有行为）。
  const fill = page === 'mcp-skills'

  return (
    <div
      data-wexora-page-host={page}
      style={{
        position: useViewportFallback ? 'fixed' : 'absolute',
        left: useViewportFallback ? 280 : box.left,
        top: useViewportFallback ? 40 : box.top,
        width: useViewportFallback ? Math.max(240, window.innerWidth - 280 - rightInset()) : box.width,
        height: useViewportFallback ? 'calc(100vh - 40px)' : box.height,
        display: 'flex',
        flexDirection: 'column',
        pointerEvents: 'auto',
        zIndex: 5,
        background: 'var(--wx-bg-base)',
        color: 'var(--wx-label-primary)',
        font: '14px/22px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif',
      }}
    >
      <div style={{ flex: 1, minHeight: 0, overflow: fill ? 'hidden' : 'auto' }}>
        <div
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: fill ? '20px 36px 0' : '20px 36px 40px',
            ...(fill
              ? { height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }
              : null),
          }}
        >
          {page === 'agent' ? (
            <AgentSection
              {...props.agent}
              {...(tabRequest === undefined ? {} : { requestedTab: tabRequest.tab, requestedTabSeq: tabRequest.seq })}
            />
          ) : page === 'bots' ? (
            <BotsPage {...props.bots} />
          ) : (
            <McpSkillsSection
              {...props.mcpSkills}
              {...(tabRequest === undefined ? {} : { requestedTab: tabRequest.tab, requestedTabSeq: tabRequest.seq })}
            />
          )}
        </div>
      </div>
    </div>
  )
}
