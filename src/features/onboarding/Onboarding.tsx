/**
 * 首次启动引导弹框。
 *
 * 视觉稿：`public/onboarding-bg.jpg`（蓝紫流线，铺在卡片下半部）。
 * 结构：logo + 产品名 / 大标题「抵达未至之境」/ 副题 / 三个特性 / 两个按钮。
 * 触发：启动页摘掉后，第一次运行（主进程 userData 里的 `onboardingSeen`）。
 *
 * 版面按视觉稿 1:1 还原：卡片 878×606、圆角 24、浅蓝灰底；上半品牌区，
 * 中部通栏流线图（按实测的缩放/位移定位），图上浮一条半透明特性胶囊，
 * 底部左主右次两个胶囊按钮。尺寸用绝对定位固定，窗口最小 1024×640 放得下。
 */

import React, { useState } from 'react'
import { createPortal } from 'react-dom'
import { BRAND_LOGO, BRAND_NAME_CN, BRAND_NAME_EN, BRAND_TAGLINE } from '@/brand'

const BG = '/static/onboarding-bg.jpg'

/** 卡片外框（视觉稿实测）。 */
const CARD_W = 878
const CARD_H = 606
const CARD_RADIUS = 24

/** 品牌主色（图标 / 主按钮渐变右端的蓝）。 */
const ICON_BLUE = '#2b5fd9'
/** 标题 / 正文的深海军蓝。 */
const INK = '#070b18'
const INK_SOFT = '#3a3a42'
/** 特性胶囊里的文字。 */
const INK_LABEL = '#242831'

/**
 * 标记「已看过」。
 *
 * 存主进程的 userData（`wexora-state.json`）而不是渲染进程的 localStorage：
 * 壳的静态服务端口每次启动都变，origin 跟着变，localStorage 追不上。
 */
function markSeen(): void {
  try {
    window.wexora?.setOnboardingSeen()
  } catch {
    /* 无壳（浏览器 dev）时忽略 */
  }
}

export interface OnboardingProps {
  /** 关闭（含「开始探索」）。 */
  onClose: () => void
  /** 「配置模型」→ 打开设置面板的模型页。 */
  onOpenSettings: () => void
}

export function Onboarding(props: OnboardingProps): React.JSX.Element | null {
  const [leaving, setLeaving] = useState(false)

  const close = (): void => {
    if (leaving) return
    setLeaving(true)
    markSeen()
    props.onClose()
  }

  const openSettings = (): void => {
    markSeen()
    props.onOpenSettings()
    props.onClose()
  }

  // portal 到 body：框架的 Modal / OnboardingSurface 会置 `#root.inert`，
  // 放在 #root 里的弹框会被一起变灰、点不动；portal 到 body 后不受影响。
  // z-index 取在框架最高层（1100）之上，保证任何弹层都在它下面。
  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 2147483646,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        // 目标稿的遮罩是偏蓝的浅灰（约 #acb2c0），不是纯黑；
        // 仍然走 token，暗色主题下由框架的 mask 变量接管。
        background: 'var(--wx-bg-mask-3)',
      }}
    >
      <div
        style={{
          position: 'relative',
          width: CARD_W,
          height: CARD_H,
          borderRadius: CARD_RADIUS,
          background: 'linear-gradient(180deg, #f2f2fa 0%, #edeffa 100%)',
          boxShadow: 'var(--wx-shadow-lv3)',
          overflow: 'hidden',
          fontFamily: 'var(--wx-font-sans)',
          color: INK,
        }}
      >
        {/* 上半：品牌 + 主张 */}
        <div style={{ position: 'absolute', top: 31, left: 40, display: 'flex', alignItems: 'center', gap: 16 }}>
          <img
            src={BRAND_LOGO}
            alt=""
            width={52}
            height={52}
            style={{ display: 'block', width: 52, height: 52, objectFit: 'contain', borderRadius: 13 }}
          />
          <span
            style={{
              font: '800 34px/1 "Segoe UI", system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif',
              letterSpacing: '-0.015em',
              color: '#060b24',
              textTransform: 'lowercase',
            }}
          >
            {BRAND_NAME_EN}
          </span>
        </div>

        <div
          style={{
            position: 'absolute',
            top: 113,
            left: 40,
            font: '800 50px/1.06 "Segoe UI", system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
            letterSpacing: '0.005em',
            color: INK,
            whiteSpace: 'nowrap',
          }}
        >
          {BRAND_TAGLINE}
        </div>

        <div
          style={{
            position: 'absolute',
            top: 179,
            left: 40,
            font: '400 22.5px/1.2 "Segoe UI", system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
            letterSpacing: '0.02em',
            color: INK_SOFT,
            whiteSpace: 'nowrap',
          }}
        >
          与{BRAND_NAME_CN}一起，探索更广阔的智能边界
        </div>

        {/* 下半：通栏流线背景 + 浮起的特性胶囊 */}
        <div
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: 269,
            height: 220,
            backgroundImage: `url(${BG})`,
            backgroundSize: '105% auto',
            backgroundPosition: '100% 79.5%',
            backgroundRepeat: 'no-repeat',
          }}
        >
          <div
            style={{
              position: 'absolute',
              left: 41,
              right: 42,
              bottom: 9,
              height: 62,
              borderRadius: 16,
              display: 'flex',
              alignItems: 'stretch',
              background: 'rgba(255, 255, 255, 0.72)',
              border: '1px solid rgba(255, 255, 255, 0.55)',
              boxShadow: '0 10px 28px rgba(23, 32, 66, 0.12)',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
            }}
          >
            <Feature icon="goal" label="理解目标" />
            <Feature icon="plan" label="规划路径" />
            <Feature icon="loop" label="持续协作" />
            {/* 两条分隔线是视觉稿上的独立装饰线（不在三等分边界上），绝对定位。 */}
            <span aria-hidden="true" style={dividerStyle(249)} />
            <span aria-hidden="true" style={dividerStyle(514)} />
          </div>
        </div>

        {/* 按钮：左主（开始探索）右次（稍后再说） */}
        <div
          style={{
            position: 'absolute',
            left: 40,
            right: 40,
            bottom: 39,
            display: 'flex',
            gap: 15,
          }}
        >
          <button type="button" onClick={close} style={{ ...primaryBtn, flex: '1 1 auto' }}>
            开始探索
          </button>
          <button type="button" onClick={openSettings} style={{ ...secondaryBtn, flex: '0 0 213px' }}>
            稍后再说
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** 特性胶囊里的分隔线：绝对定位在视觉稿实测位置（相对胶囊左缘）。 */
function dividerStyle(left: number): React.CSSProperties {
  return {
    position: 'absolute',
    left,
    top: 16,
    bottom: 16,
    width: 1,
    background: 'rgba(15, 22, 45, 0.10)',
  }
}

function Feature(props: { icon: 'goal' | 'plan' | 'loop'; label: string }): React.JSX.Element {
  return (
    <div
      style={{
        flex: '1 1 0',
        minWidth: 0,
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        // 视觉稿里每格的文字居中、图标挂在文字左侧；把整组左移半个
        // 「图标 + 间距」的宽度，让文字落回格子中心。
        paddingRight: 38,
        gap: 14,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          flex: 'none',
          width: 24,
          height: 24,
          borderRadius: '50%',
          border: `1.5px solid ${ICON_BLUE}`,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: ICON_BLUE,
        }}
      >
        <IconGlyph name={props.icon} />
      </span>
      <span
        style={{
          font: '500 19px/1 "Segoe UI", system-ui, -apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
          letterSpacing: '0.01em',
          color: INK_LABEL,
          whiteSpace: 'nowrap',
        }}
      >
        {props.label}
      </span>
    </div>
  )
}

/** 三个特性图标：右进箭头 / 阶梯路径 / 双环相扣，都是 24 视距内的细线稿。 */
function IconGlyph(props: { name: 'goal' | 'plan' | 'loop' }): React.JSX.Element {
  const common = {
    width: 15 as number,
    height: 15 as number,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  if (props.name === 'goal') {
    return (
      <svg {...common}>
        <path d="M4.5 9.2h7" />
        <path d="M4.5 14.8h7" />
        <path d="M11.5 9.2 16.5 12l-5 2.8z" />
      </svg>
    )
  }
  if (props.name === 'plan') {
    return (
      <svg {...common}>
        <circle cx="7.2" cy="7.2" r="1.5" fill="currentColor" stroke="none" />
        <path d="M7.2 7.2H16v4.6H9.4v4.4H17" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <g transform="rotate(-28 12 12)">
        <ellipse cx="9.6" cy="12" rx="4.4" ry="3.2" />
        <ellipse cx="14.4" cy="12" rx="4.4" ry="3.2" />
      </g>
    </svg>
  )
}

const primaryBtn: React.CSSProperties = {
  height: 57,
  borderRadius: 29,
  border: 'none',
  background: 'linear-gradient(90deg, #0538ae 0%, #2c95e6 100%)',
  color: '#ffffff',
  fontFamily: 'var(--wx-font-sans)',
  fontSize: 20,
  lineHeight: '57px',
  fontWeight: 600,
  letterSpacing: '0.02em',
  cursor: 'default',
  // 视觉稿的主按钮文字不在几何中心，而是偏右（左侧留白更大）；用左内边距
  // 把居中文字推到实测位置（卡片坐标 x≈426，按钮左缘 40、宽 570）。
  paddingLeft: 203,
  paddingRight: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
}

const secondaryBtn: React.CSSProperties = {
  height: 57,
  borderRadius: 29,
  border: '1px solid rgba(15, 22, 45, 0.10)',
  background: '#ffffff',
  color: INK,
  fontFamily: 'var(--wx-font-sans)',
  fontSize: 20,
  lineHeight: '57px',
  fontWeight: 500,
  letterSpacing: '0.02em',
  cursor: 'default',
}
