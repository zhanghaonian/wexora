/**
 * 视觉设计与 HTML 渲染引擎（零 npm 依赖，使用 Chromium CDP 光栅化 / 打印 PDF）。
 *
 * 支持：
 *   - 内置高质量模板：poster / social-card / infographic / cover / ui-mockup / brand-board；
 *   - 任意自定义 HTML（片段或完整文档），支持 <base href> 引用工作区相对资源；
 *   - 输出 PNG / JPEG / PDF，同时保留可编辑 HTML；
 *   - 渲染后自动检测文字溢出 / 超出版心，返回 warnings 并把预览图回给模型自检。
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { withBrowser } from './browserCdp.js'
import { ensureDataDir } from '../store/paths.js'
import { detectImageMeta } from '../utils/imageMeta.js'

export type DesignTemplateId = 'poster' | 'social-card' | 'infographic' | 'cover' | 'ui-mockup' | 'brand-board'
export type DesignThemeId = 'minimal' | 'dark-tech' | 'editorial' | 'gradient' | 'fresh' | 'ink'

interface DesignPalette {
  bg: string
  surface: string
  surface2: string
  text: string
  muted: string
  accent: string
  accent2: string
  border: string
  font: string
  radius: number
}

export const DESIGN_THEMES: Record<DesignThemeId, DesignPalette> = {
  minimal: {
    bg: '#F6F7FB',
    surface: '#FFFFFF',
    surface2: '#EEF3FF',
    text: '#111827',
    muted: '#5B6475',
    accent: '#2F6BFF',
    accent2: '#111827',
    border: '#E4E8F1',
    font: '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif',
    radius: 22,
  },
  'dark-tech': {
    bg: '#080F22',
    surface: '#121C36',
    surface2: '#192647',
    text: '#EEF4FF',
    muted: '#9BB0D4',
    accent: '#39E6C5',
    accent2: '#4D8DFF',
    border: '#26375E',
    font: '"Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    radius: 24,
  },
  editorial: {
    bg: '#F4EFE6',
    surface: '#FFFCF7',
    surface2: '#ECE4D6',
    text: '#1E1B18',
    muted: '#6E655B',
    accent: '#D94B2B',
    accent2: '#1F4E5F',
    border: '#DDD2C1',
    font: '"Georgia", "Noto Serif SC", "Songti SC", "SimSun", serif',
    radius: 8,
  },
  gradient: {
    bg: 'linear-gradient(135deg, #241047 0%, #3B176B 48%, #0C2B5B 100%)',
    surface: 'rgba(255,255,255,0.10)',
    surface2: 'rgba(255,255,255,0.16)',
    text: '#FFFFFF',
    muted: '#D7CBFF',
    accent: '#FF4FA3',
    accent2: '#38E8FF',
    border: 'rgba(255,255,255,0.22)',
    font: '"Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    radius: 28,
  },
  fresh: {
    bg: '#EEF8F4',
    surface: '#FFFFFF',
    surface2: '#DCF3EA',
    text: '#14332A',
    muted: '#4E6E65',
    accent: '#0FA97E',
    accent2: '#F59E0B',
    border: '#CBE9DC',
    font: '"Microsoft YaHei", "PingFang SC", system-ui, sans-serif',
    radius: 26,
  },
  ink: {
    bg: '#F3EFE6',
    surface: '#FAF7F0',
    surface2: '#E8E1D2',
    text: '#1C1C1A',
    muted: '#6B665C',
    accent: '#B7352B',
    accent2: '#33454E',
    border: '#D5CCBA',
    font: '"STKaiti", "KaiTi", "Noto Serif SC", "Songti SC", serif',
    radius: 6,
  },
}

export interface DesignItem {
  label?: string
  value?: string | number
  text?: string
  title?: string
  color?: string
  tag?: string
  image?: string
}

export interface DesignTemplateInput {
  template?: DesignTemplateId
  theme?: DesignThemeId
  title?: string
  subtitle?: string
  body?: string
  badge?: string
  footer?: string
  accent?: string
  background?: string
  items?: DesignItem[]
  buttonText?: string
  url?: string
}

const DEFAULT_SIZES: Record<DesignTemplateId, { width: number; height: number }> = {
  poster: { width: 1080, height: 1440 },
  'social-card': { width: 1080, height: 1440 },
  infographic: { width: 1200, height: 1500 },
  cover: { width: 1600, height: 900 },
  'ui-mockup': { width: 1440, height: 900 },
  'brand-board': { width: 1600, height: 1000 },
}

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeColor(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  return /^(#[0-9a-fA-F]{3,8}|rgba?\([\d.,\s%]+\)|hsla?\([\d.,\s%]+\)|[a-zA-Z]{3,20}|linear-gradient\([^;]{0,200}\))$/.test(trimmed)
    ? trimmed
    : fallback
}

function normalizeImageSrc(src: string | undefined, baseDir: string | undefined): string | undefined {
  if (src === undefined || src.trim().length === 0) return undefined
  const trimmed = src.trim()
  if (/^(https?:|data:|file:)/i.test(trimmed)) return trimmed
  if (path.isAbsolute(trimmed)) return pathToFileURL(trimmed).href
  if (baseDir !== undefined) return pathToFileURL(path.resolve(baseDir, trimmed)).href
  return trimmed
}

function paletteFor(theme: DesignThemeId, accent?: string, background?: string): DesignPalette {
  const base = DESIGN_THEMES[theme] ?? DESIGN_THEMES.minimal
  return {
    ...base,
    accent: safeColor(accent, base.accent),
    bg: safeColor(background, base.bg),
  }
}

export function defaultDesignSize(template: DesignTemplateId): { width: number; height: number } {
  return DEFAULT_SIZES[template] ?? DEFAULT_SIZES.poster
}

/** 生成内置设计模板 HTML（自包含内联 CSS，不依赖外网字体 / CDN）。 */
export function buildDesignHtml(
  input: DesignTemplateInput,
  options?: { baseDir?: string; customCss?: string; width?: number; height?: number },
): string {
  const template: DesignTemplateId = input.template ?? 'poster'
  const theme: DesignThemeId = input.theme ?? (template === 'brand-board' ? 'minimal' : 'minimal')
  const p = paletteFor(theme, input.accent, input.background)
  const defaults = defaultDesignSize(template)
  const size = { width: Math.round(options?.width ?? defaults.width), height: Math.round(options?.height ?? defaults.height) }
  const items = Array.isArray(input.items) ? input.items.slice(0, 24) : []
  const title = input.title ?? (template === 'ui-mockup' ? '产品工作台' : '设计标题')
  const subtitle = input.subtitle ?? ''
  const body = input.body ?? ''
  const badge = input.badge ?? ''
  const footer = input.footer ?? ''
  const baseDir = options?.baseDir

  const baseCss = `
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; width: ${size.width}px; height: ${size.height}px; overflow: hidden; }
body {
  font-family: ${p.font};
  color: ${p.text};
  background: ${p.bg};
  -webkit-font-smoothing: antialiased;
  overflow-wrap: break-word;
}
.canvas { width: ${size.width}px; min-height: ${size.height}px; position: relative; padding: 64px 72px; display: flex; flex-direction: column; }
.badge { display: inline-flex; align-items: center; gap: 10px; align-self: flex-start; padding: 10px 20px; border-radius: 999px; font-size: 22px; font-weight: 700; letter-spacing: .04em; background: ${p.surface2}; color: ${p.accent}; border: 1px solid ${p.border}; }
.title { margin: 24px 0 16px; font-size: 74px; line-height: 1.12; font-weight: 850; letter-spacing: -0.02em; }
.subtitle { margin: 0 0 28px; font-size: 32px; line-height: 1.45; color: ${p.muted}; font-weight: 500; }
.body { margin: 0 0 32px; font-size: 26px; line-height: 1.75; color: ${p.muted}; }
.footer { margin-top: auto; padding-top: 28px; display: flex; justify-content: space-between; align-items: center; font-size: 20px; color: ${p.muted}; border-top: 2px solid ${p.border}; }
.card { background: ${p.surface}; border: 1px solid ${p.border}; border-radius: ${p.radius}px; box-shadow: 0 14px 34px rgba(0,0,0,0.05); }
.glow { position: absolute; width: 520px; height: 520px; border-radius: 50%; filter: blur(110px); opacity: .22; background: ${p.accent}; right: -160px; top: -120px; pointer-events: none; }
${options?.customCss ?? ''}
`

  let content = ''
  if (template === 'poster') {
    content = `
      <div class="glow"></div>
      <div class="canvas" style="z-index:1; justify-content:space-between; padding:76px 80px;">
        <div>
          <div style="display:flex; justify-content:space-between; align-items:center;">
            ${badge ? `<span class="badge">${esc(badge)}</span>` : '<span></span>'}
            <span style="font-size:20px; color:${p.muted}; font-weight:700; letter-spacing:.12em;">${esc(input.url ?? 'WEXORA STUDIO')}</span>
          </div>
          <div class="title" style="font-size:96px; margin-top:88px;">${esc(title)}</div>
          ${subtitle ? `<div class="subtitle" style="font-size:36px; color:${p.text}; opacity:.86;">${esc(subtitle)}</div>` : ''}
          ${body ? `<div class="body" style="max-width:88%; margin-top:30px;">${esc(body)}</div>` : ''}
        </div>
        ${
          items.length > 0
            ? `<div style="flex:1; display:flex; flex-direction:column; justify-content:center; margin:32px 0;"><div style="display:grid; grid-template-columns:repeat(${items.length <= 2 ? 2 : Math.min(3, items.length)}, 1fr); gap:22px;">
              ${items
                .map((item) => {
                  const img = normalizeImageSrc(item.image, baseDir)
                  return `<div class="card" style="padding:30px 28px; border-top:6px solid ${safeColor(item.color, p.accent)};">
                  ${img !== undefined ? `<img src="${esc(img)}" style="width:100%; height:180px; object-fit:cover; border-radius:14px; margin-bottom:20px;"/>` : ''}
                  ${item.tag ? `<div style="font-size:18px; color:${p.accent}; font-weight:700; margin-bottom:8px;">${esc(item.tag)}</div>` : ''}
                  <div style="font-size:${item.value !== undefined ? '52px' : '30px'}; font-weight:800; line-height:1.2;">${esc(item.value ?? item.title ?? item.label ?? '')}</div>
                  <div style="font-size:22px; color:${p.muted}; margin-top:10px; line-height:1.45;">${esc(item.label ?? item.text ?? item.title ?? '')}</div>
                </div>`
                })
                .join('')}
            </div></div>`
            : ''
        }
        <div class="footer"><span>${esc(footer || ' Designed with clarity ')}</span><span style="color:${p.accent}; font-weight:800;">●</span></div>
      </div>`
  } else if (template === 'social-card') {
    content = `
      <div class="canvas" style="padding:64px; justify-content:space-between;">
        <div class="card" style="flex:1; padding:64px 56px; display:flex; flex-direction:column; position:relative; overflow:hidden;">
          <div style="position:absolute; left:0; top:0; width:100%; height:14px; background:linear-gradient(90deg, ${p.accent}, ${p.accent2});"></div>
          ${badge ? `<span class="badge" style="font-size:24px; background:${p.accent}; color:#fff; border:none;">${esc(badge)}</span>` : ''}
          <div class="title" style="font-size:92px; line-height:1.16; margin-top:38px;">${esc(title)}</div>
          ${subtitle ? `<div class="subtitle" style="font-size:36px; background:${p.surface2}; padding:16px 22px; border-left:8px solid ${p.accent}; border-radius:0 12px 12px 0;">${esc(subtitle)}</div>` : ''}
          <div style="display:flex; flex-direction:column; gap:24px; margin-top:32px;">
            ${items
              .slice(0, 8)
              .map(
                (item, index) => `<div style="display:flex; gap:22px; align-items:flex-start; background:${p.surface2}; padding:26px 28px; border-radius:${p.radius}px;">
                <div style="flex:0 0 50px; height:50px; border-radius:16px; background:${p.accent}; color:#fff; font-weight:800; font-size:26px; display:flex; align-items:center; justify-content:center;">${index + 1}</div>
                <div style="flex:1; min-width:0;">
                  <div style="font-size:32px; font-weight:800; line-height:1.35;">${esc(item.title ?? item.label ?? item.text ?? '')}</div>
                  ${item.text !== undefined && item.text !== (item.title ?? item.label) ? `<div style="font-size:24px; color:${p.muted}; margin-top:8px; line-height:1.5;">${esc(item.text)}</div>` : ''}
                </div>
              </div>`,
              )
              .join('')}
          </div>
          ${body ? `<div class="body" style="margin-top:28px; font-size:25px;">${esc(body)}</div>` : ''}
          <div class="footer" style="margin-top:auto;"><span>${esc(footer)}</span><span>#干货分享</span></div>
        </div>
      </div>`
  } else if (template === 'infographic') {
    const numericValues = items.map((it) => Number(it.value)).filter((v) => Number.isFinite(v) && v >= 0)
    const maxValue = Math.max(1, ...numericValues)
    content = `
      <div class="canvas" style="padding:64px;">
        ${badge ? `<span class="badge">${esc(badge)}</span>` : ''}
        <div class="title" style="font-size:68px;">${esc(title)}</div>
        ${subtitle ? `<div class="subtitle">${esc(subtitle)}</div>` : ''}
        <div style="display:grid; grid-template-columns:repeat(${Math.min(4, Math.max(2, items.length <= 4 ? items.length : 3))}, 1fr); gap:20px; margin:12px 0 36px;">
          ${items
            .slice(0, 8)
            .map(
              (item, index) => `<div class="card" style="padding:26px 24px; background:${index % 2 === 0 ? p.surface : p.surface2};">
              <div style="font-size:44px; font-weight:850; color:${safeColor(item.color, p.accent)}; line-height:1.15;">${esc(item.value ?? '—')}</div>
              <div style="font-size:23px; font-weight:700; margin-top:12px;">${esc(item.label ?? item.title ?? '')}</div>
              ${item.text ? `<div style="font-size:19px; color:${p.muted}; margin-top:8px;">${esc(item.text)}</div>` : ''}
            </div>`,
            )
            .join('')}
        </div>
        ${
          numericValues.length > 0
            ? `<div class="card" style="padding:32px 36px; margin-bottom:30px;">
              <div style="font-size:28px; font-weight:800; margin-bottom:24px;">数据对比</div>
              ${items
                .filter((item) => Number.isFinite(Number(item.value)))
                .map(
                  (item) => `<div style="display:grid; grid-template-columns:180px 1fr 100px; gap:18px; align-items:center; margin:18px 0;">
                  <div style="font-size:22px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(item.label ?? item.title ?? '')}</div>
                  <div style="height:28px; background:${p.surface2}; border-radius:999px; overflow:hidden;"><div style="width:${Math.max(2, Math.round((Number(item.value) / maxValue) * 100))}%; height:100%; background:linear-gradient(90deg, ${safeColor(item.color, p.accent)}, ${p.accent2}); border-radius:999px;"></div></div>
                  <div style="font-size:22px; font-weight:800; text-align:right;">${esc(item.value)}</div>
                </div>`,
                )
                .join('')}
            </div>`
            : ''
        }
        ${body ? `<div class="card" style="padding:30px 34px; margin-bottom:24px;"><div class="body" style="margin:0; color:${p.text};">${esc(body)}</div></div>` : ''}
        <div class="footer"><span>${esc(footer)}</span><span>INFOGRAPHIC</span></div>
      </div>`
  } else if (template === 'cover') {
    content = `
      <div class="glow"></div>
      <div class="glow" style="left:-120px; top:auto; bottom:-180px; background:${p.accent2};"></div>
      <div class="canvas" style="z-index:1; justify-content:center; padding:84px 100px;">
        ${badge ? `<span class="badge" style="font-size:22px; background:${p.surface};">${esc(badge)}</span>` : ''}
        <div class="title" style="font-size:104px; margin:32px 0 24px; max-width:92%;">${esc(title)}</div>
        ${subtitle ? `<div class="subtitle" style="font-size:38px; max-width:80%;">${esc(subtitle)}</div>` : ''}
        ${body ? `<div class="body" style="font-size:26px; max-width:72%;">${esc(body)}</div>` : ''}
        <div style="margin-top:56px; display:flex; align-items:center; gap:24px;">
          ${input.buttonText ? `<div style="background:${p.accent}; color:#0B1020; padding:18px 36px; border-radius:999px; font-size:26px; font-weight:800;">${esc(input.buttonText)}</div>` : ''}
          <div style="font-size:24px; color:${p.muted};">${esc(footer)}</div>
        </div>
      </div>`
  } else if (template === 'ui-mockup') {
    const cards = items.slice(0, 6)
    content = `
      <div style="padding:36px; background:${p.bg};">
        <div class="card" style="height:${size.height - 72}px; overflow:hidden; display:flex; flex-direction:column; box-shadow:0 30px 80px rgba(15,23,42,.14);">
          <div style="height:54px; background:${p.surface2}; border-bottom:1px solid ${p.border}; display:flex; align-items:center; padding:0 22px; gap:10px;">
            <span style="width:14px;height:14px;border-radius:50%;background:#FF5F57;"></span><span style="width:14px;height:14px;border-radius:50%;background:#FEBC2E;"></span><span style="width:14px;height:14px;border-radius:50%;background:#28C840;"></span>
            <div style="margin-left:22px; background:${p.surface}; border:1px solid ${p.border}; border-radius:9px; padding:7px 20px; font-size:15px; color:${p.muted}; width:420px;">${esc(input.url ?? 'https://app.example.com/dashboard')}</div>
          </div>
          <div style="flex:1; display:flex; min-height:0;">
            <div style="width:236px; background:${p.surface}; border-right:1px solid ${p.border}; padding:28px 20px;">
              <div style="font-size:23px; font-weight:850; color:${p.accent}; margin-bottom:32px;">◆ ${esc(input.badge || 'Brand Studio')}</div>
              ${['总览 Dashboard', '数据分析', '项目空间', '成员协作', '品牌资产', '系统设置']
                .map(
                  (label, i) => `<div style="padding:14px 16px; margin-bottom:8px; border-radius:12px; font-size:18px; font-weight:${i === 0 ? '800' : '500'}; background:${i === 0 ? p.surface2 : 'transparent'}; color:${i === 0 ? p.accent : p.muted};">${label}</div>`,
                )
                .join('')}
            </div>
            <div style="flex:1; padding:34px 38px; background:${p.bg}; overflow:hidden;">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <div><div style="font-size:34px; font-weight:850;">${esc(title)}</div><div style="font-size:17px; color:${p.muted}; margin-top:6px;">${esc(subtitle || '关键指标实时更新 · 数据概览')}</div></div>
                <div style="background:${p.accent}; color:#fff; font-size:17px; font-weight:700; padding:12px 24px; border-radius:12px;">${esc(input.buttonText ?? '+ 新建项目')}</div>
              </div>
              <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:22px; margin-top:28px;">
                ${(cards.length > 0 ? cards : [
                  { value: '¥ 128,400', label: '本月收入', text: '+24.5% 较上月' },
                  { value: '8,942', label: '活跃用户', text: '+12.8% 较上月' },
                  { value: '98.2%', label: '转化率', text: '+3.4% 较上月' },
                ])
                  .map(
                    (item) => `<div class="card" style="padding:24px;">
                    <div style="font-size:16px; color:${p.muted};">${esc(item.label ?? item.title ?? '')}</div>
                    <div style="font-size:36px; font-weight:850; margin-top:10px;">${esc(item.value ?? '—')}</div>
                    <div style="font-size:15px; color:${p.accent}; margin-top:10px;">${esc(item.text ?? '')}</div>
                  </div>`,
                  )
                  .join('')}
              </div>
              <div class="card" style="margin-top:24px; padding:26px 28px;">
                <div style="display:flex; justify-content:space-between; font-size:20px; font-weight:800; margin-bottom:18px;"><span>${esc(body || '近期动态与任务进展')}</span><span style="color:${p.accent}; font-size:16px;">查看全部 →</span></div>
                ${['需求评审与原型确认', '视觉稿走查与设计交付', '前端联调与验收测试', '发布上线与数据复盘']
                  .map(
                    (row, i) => `<div style="display:grid; grid-template-columns:1fr 150px 130px; padding:15px 0; border-top:1px solid ${p.border}; font-size:17px;">
                    <span style="font-weight:600;">${row}</span><span style="color:${p.muted};">设计 / 研发组</span><span style="color:${i === 0 ? p.accent : p.muted}; font-weight:700;">${i === 0 ? '进行中' : i === 1 ? '待验收' : '已完成'}</span>
                  </div>`,
                  )
                  .join('')}
              </div>
            </div>
          </div>
        </div>
      </div>`
  } else {
    // brand-board
    const swatches = items.filter((it) => typeof it.color === 'string' || (typeof it.value === 'string' && String(it.value).startsWith('#')))
    content = `
      <div class="canvas" style="padding:64px; gap:28px;">
        <div style="display:flex; justify-content:space-between; align-items:flex-end; border-bottom:3px solid ${p.text}; padding-bottom:28px;">
          <div><div style="font-size:22px; font-weight:800; color:${p.accent}; letter-spacing:.16em;">BRAND IDENTITY</div><div style="font-size:68px; font-weight:900; margin-top:8px;">${esc(title)}</div></div>
          <div style="font-size:26px; color:${p.muted};">${esc(subtitle)}</div>
        </div>
        <div style="display:grid; grid-template-columns:1.1fr 1fr; gap:28px; flex:1;">
          <div style="display:flex; flex-direction:column; gap:24px;">
            <div class="card" style="padding:36px; flex:1; display:flex; flex-direction:column; justify-content:center; background:${p.accent}; color:#fff; border:none;">
              <div style="font-size:150px; font-weight:900; line-height:1;">${esc(title.slice(0, 2))}</div>
              <div style="font-size:28px; margin-top:24px; opacity:.9;">${esc(input.body || footer)}</div>
            </div>
            <div class="card" style="padding:32px;">
              <div style="font-size:20px; font-weight:800; color:${p.muted}; margin-bottom:14px;">TYPOGRAPHY 字体规范</div>
              <div style="font-size:46px; font-weight:800;">Aa 字體排版 123</div>
              <div style="font-size:22px; color:${p.muted}; margin-top:8px;">清晰的信息层级与舒适的阅读节奏</div>
            </div>
          </div>
          <div class="card" style="padding:32px; display:flex; flex-direction:column;">
            <div style="font-size:20px; font-weight:800; color:${p.muted}; margin-bottom:22px;">COLOR SYSTEM 色彩系统</div>
            <div style="display:grid; grid-template-columns:repeat(2, 1fr); gap:20px; flex:1;">
              ${(swatches.length > 0
                ? swatches
                : [
                    { color: p.accent, label: 'Primary 主色' },
                    { color: p.accent2, label: 'Secondary 辅色' },
                    { color: p.text, label: 'Ink 墨色' },
                    { color: p.bg === '#FFFFFF' ? '#EEF2FF' : p.surface2, label: 'Surface 底色' },
                  ]
              )
                .map((item) => {
                  const swatchColor = safeColor(item.color ?? String(item.value ?? ''), p.accent)
                  return `<div class="card" style="overflow:hidden; border-radius:18px;">
                  <div style="height:150px; background:${swatchColor};"></div>
                  <div style="padding:18px 20px;"><div style="font-size:22px; font-weight:800;">${esc(item.label ?? item.title ?? 'Brand Color')}</div><div style="font-size:18px; color:${p.muted}; font-family:monospace; margin-top:4px;">${esc(swatchColor.toUpperCase())}</div></div>
                </div>`
                })
                .join('')}
            </div>
          </div>
        </div>
      </div>`
  }

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><style>${baseCss}</style></head>
<body><div style="width:${size.width}px">${content}</div></body></html>`
}

/** 把任意 HTML 片段 / 完整 HTML 包成带基础样式与 <base> 的可渲染文档。 */
export function wrapCustomHtml(
  html: string,
  options: { baseDir?: string; title?: string; background?: string; css?: string; pageSizeCss?: string } = {},
): string {
  const baseHref =
    options.baseDir !== undefined ? `<base href="${esc(pathToFileURL(path.resolve(options.baseDir) + path.sep).href)}"/>` : ''
  const headExtras = `<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>${baseHref}<title>${esc(options.title ?? 'Wexora Design')}</title><style>*,*::before,*::after{box-sizing:border-box;}body{margin:0;font-family:"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",system-ui,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;}img{max-width:100%;}${options.background !== undefined ? `html,body{background:${safeColor(options.background, '#FFFFFF')};}` : ''}${options.css ?? ''}${options.pageSizeCss ?? ''}</style>`
  if (/<html[\s>]/i.test(html)) {
    if (baseHref !== '' && /<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}\n${headExtras}`)
    if (baseHref !== '') return html.replace(/<html[^>]*>/i, (m) => `${m}\n${headExtras}`)
    return html
  }
  return `<!doctype html><html lang="zh-CN"><head>${headExtras}</head><body>${html}</body></html>`
}

/** 把 DOCX 风格的内容块转成适合打印 PDF 的精致 HTML。 */
export function blocksToPrintHtml(
  title: string | undefined,
  blocks: Array<Record<string, unknown>>,
): string {
  const parts: string[] = []
  if (title !== undefined && title.trim() !== '') parts.push(`<h1 class="doc-title">${esc(title)}</h1>`)
  for (const block of blocks) {
    const type = typeof block.type === 'string' ? block.type : ''
    if (type === 'pagebreak') {
      parts.push('<div style="break-after:page; page-break-after:always;"></div>')
      continue
    }
    if (type === 'table') {
      const headers = Array.isArray(block.headers) ? block.headers.map(esc) : []
      const rows = Array.isArray(block.rows) ? block.rows : []
      parts.push(
        `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
          .map((row) => `<tr>${(Array.isArray(row) ? row : [row]).map((cell) => `<td>${esc(cell ?? '')}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`,
      )
      continue
    }
    if (type === 'image') {
      const src = typeof block.path === 'string' ? pathToFileURL(block.path).href : typeof block.image === 'string' ? esc(block.image) : ''
      if (src !== '') parts.push(`<figure style="margin:14pt 0;"><img src="${src}" style="max-height:680px; display:block; margin:0 auto;"/></figure>`)
      continue
    }
    const text = esc(block.text ?? '')
    if (text.length === 0) continue
    const level = typeof block.level === 'number' ? block.level : block.heading === true ? 1 : 0
    const color = typeof block.color === 'string' ? ` style="color:#${esc(block.color.replace(/^#/, ''))}"` : ''
    if (level > 0) {
      const tag = level >= 3 ? 'h3' : level === 2 ? 'h2' : 'h1'
      parts.push(`<${tag}${color}>${text}</${tag}>`)
    } else if (type === 'quote' || block.list === 'quote') {
      parts.push(`<blockquote${color}>${text}</blockquote>`)
    } else if (type === 'code') {
      parts.push(`<pre><code>${text}</code></pre>`)
    } else if (block.list === 'bullet' || block.list === 'number') {
      parts.push(`<p class="bullet">${block.list === 'bullet' ? '• ' : ''}${text}</p>`)
    } else {
      parts.push(`<p${color}>${text}</p>`)
    }
  }
  return wrapCustomHtml(parts.join('\n'), {
    title: title ?? 'Document',
    css: `
      body { padding: 18mm 18mm 20mm; color: #1F2937; font-size: 11pt; line-height: 1.72; }
      .doc-title { font-size: 24pt !important; border-bottom: 3px solid #2F6BFF; padding-bottom: 10pt; margin-bottom: 18pt !important; }
      h1 { font-size: 17pt; margin: 20pt 0 8pt; color: #111827; break-after: avoid; }
      h2 { font-size: 14pt; margin: 16pt 0 6pt; color: #1E3A8A; break-after: avoid; }
      h3 { font-size: 12pt; margin: 12pt 0 4pt; color: #1F2937; break-after: avoid; }
      p { margin: 0 0 8pt; text-align: justify; }
      .bullet { padding-left: 12pt; text-indent: -8pt; }
      blockquote { margin: 12pt 0; padding: 10pt 14pt; background: #F3F6FF; border-left: 4px solid #2F6BFF; color: #374151; }
      pre { background: #F6F8FA; border: 1px solid #E5E7EB; border-radius: 6px; padding: 10pt; font-size: 9.5pt; white-space: pre-wrap; }
      table { width: 100%; border-collapse: collapse; margin: 12pt 0; font-size: 10pt; break-inside: avoid; }
      th { background: #EEF2FF; font-weight: 700; text-align: left; }
      th, td { border: 1px solid #D6DCE8; padding: 6pt 8pt; }
      figure { break-inside: avoid; }
    `,
  })
}

export interface RenderHtmlInput {
  html: string
  path: string
  format?: 'png' | 'jpeg' | 'pdf'
  width?: number
  height?: number
  scale?: number
  fullPage?: boolean
  transparent?: boolean
  quality?: number
  landscape?: boolean
  pageSize?: 'A4' | 'Letter' | 'A3' | '16:9'
  marginIn?: number
  saveHtml?: boolean
  htmlPath?: string
  baseDir?: string
  timeoutMs?: number
}

export interface RenderHtmlResult {
  ok: boolean
  path: string
  htmlPath?: string
  format: 'png' | 'jpeg' | 'pdf'
  width: number
  height: number
  bytes: number
  warnings: string[]
  preview?: { data: string; mimeType: string }
  error?: string
}

interface LayoutDiagnostics {
  warnings: string[]
  textLength: number
}

function paperInches(size: RenderHtmlInput['pageSize']): { width: number; height: number; pxW: number; pxH: number } {
  if (size === 'Letter') return { width: 8.5, height: 11, pxW: 816, pxH: 1056 }
  if (size === 'A3') return { width: 11.69, height: 16.54, pxW: 1122, pxH: 1587 }
  if (size === '16:9') return { width: 13.333, height: 7.5, pxW: 1280, pxH: 720 }
  return { width: 8.27, height: 11.69, pxW: 794, pxH: 1123 }
}

export async function renderHtmlToFile(input: RenderHtmlInput): Promise<RenderHtmlResult> {
  const format = input.format ?? 'png'
  const width = Math.max(200, Math.min(6000, Math.round(input.width ?? 1200)))
  const height = Math.max(200, Math.min(8000, Math.round(input.height ?? 800)))
  const scale = Math.max(1, Math.min(3, input.scale ?? (format === 'pdf' ? 1 : 2)))
  const marginIn = Math.max(0, Math.min(2, input.marginIn ?? 0))
  const target = input.path

  let html = input.html
  let htmlPath = input.htmlPath
  if (format === 'pdf' && input.pageSize !== undefined) {
    const paper = paperInches(input.pageSize)
    const pageCss = `<style>@page{size:${paper.width}in ${paper.height}in;margin:0;}</style>`
    if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, `${pageCss}</head>`)
    else html = pageCss + html
  }

  const htmlDir = path.dirname(target)
  fs.mkdirSync(htmlDir, { recursive: true })
  if (input.saveHtml !== false) {
    htmlPath ??= path.join(htmlDir, `${path.basename(target, path.extname(target))}.html`)
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true })
  }
  const tempDir = path.join(ensureDataDir(), 'render-tmp')
  fs.mkdirSync(tempDir, { recursive: true })
  const tempHtml = path.join(tempDir, `render-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`)
  fs.writeFileSync(tempHtml, html, 'utf8')

  const paper = paperInches(input.pageSize)
  const cssWidth = format === 'pdf' ? (input.landscape ? paper.pxH : paper.pxW) : width
  const cssHeight = format === 'pdf' ? (input.landscape ? paper.pxW : paper.pxH) : height

  try {
    const rendered = await withBrowser(
      async (browser) => {
        await browser.call(
          'Emulation.setDeviceMetricsOverride',
          { width: cssWidth, height: cssHeight, deviceScaleFactor: 1, mobile: false },
        )
        await browser.call('Emulation.setDefaultBackgroundColorOverride', {})
        await browser.navigate(`${pathToFileURL(tempHtml).href}#render=${Date.now()}`, {
          timeoutMs: input.timeoutMs ?? 30_000,
          waitUntil: 'load',
        })
        // 等待字体与本地图片解码完成，避免截图缺图。
        await browser.evaluate(
          `Promise.race([
            (async () => {
              if (document.fonts && document.fonts.ready) await document.fonts.ready;
              await Promise.all(Array.from(document.images).map(img => img.complete ? 1 : new Promise(r => { img.onload = r; img.onerror = r; setTimeout(r, 5000); })));
            })(),
            new Promise(r => setTimeout(r, 6000))
          ]).then(() => true)`,
        ).catch(() => false)
        await new Promise((resolve) => setTimeout(resolve, 120))

        const diag = await browser
          .evaluate<LayoutDiagnostics>(
            `(() => {
              const warnings = [];
              const w = ${cssWidth}, h = ${cssHeight};
              const els = Array.from(document.querySelectorAll('body *'));
              let overflowCount = 0, clippedCount = 0;
              for (const el of els) {
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                if (el.scrollWidth > el.clientWidth + 4 && (st.overflowX === 'hidden' || st.textOverflow === 'ellipsis') && el.children.length === 0) {
                  overflowCount++;
                  if (warnings.length < 8) warnings.push('文字可能被横向截断：' + (el.textContent || '').trim().slice(0, 36));
                }
                if (el.children.length === 0 && (el.textContent || '').trim().length > 0) {
                  if (r.right > w + 2 || r.bottom > h + 2) {
                    clippedCount++;
                    if (warnings.length < 14) warnings.push('内容超出画布边界：' + (el.textContent || '').trim().slice(0, 36));
                  }
                  const fontSize = parseFloat(st.fontSize);
                  if (fontSize > 0 && fontSize < 10) warnings.push('存在过小字号（<10px），可能影响阅读');
                }
              }
              if (${format !== 'pdf' && input.fullPage !== true} && document.documentElement.scrollHeight > h + 4) {
                warnings.push('页面实际高度 ' + document.documentElement.scrollHeight + 'px 超过目标高度 ' + h + 'px，底部可能被裁切；可调大 height 或精简文案');
              }
              void clippedCount;
              return { warnings: Array.from(new Set(warnings)).slice(0, 16), textLength: (document.body.innerText || '').length };
            })()`,
          )
          .catch(() => ({ warnings: [], textLength: 0 }))

        if (format === 'pdf') {
          // PDF 用真实纸张大小的视口截图作为首页预览。
          await browser.call(
            'Emulation.setDeviceMetricsOverride',
            { width: cssWidth, height: cssHeight, deviceScaleFactor: 1, mobile: false },
          )
          const shot = await browser.screenshot({ format: 'jpeg', quality: 80 })
          const pdf = await browser.printPdf({
            landscape: input.landscape === true,
            printBackground: true,
            paperWidthIn: paper.width,
            paperHeightIn: paper.height,
            preferCssPageSize: true,
            marginIn: marginIn,
          })
          fs.mkdirSync(path.dirname(target), { recursive: true })
          fs.writeFileSync(target, pdf)
          return { diag, preview: { data: shot.data, mimeType: 'image/jpeg' }, pdfWidth: Math.round(cssWidth), pdfHeight: Math.round(cssHeight) }
        }

        if (input.transparent === true && format === 'png') {
          await browser.call('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
        }
        await browser.call(
          'Emulation.setDeviceMetricsOverride',
          { width: cssWidth, height: cssHeight, deviceScaleFactor: scale, mobile: false },
        )
        const shotParams: Record<string, unknown> = {
          format,
          ...(format === 'jpeg' ? { quality: Math.max(10, Math.min(100, Math.round(input.quality ?? 90))) } : {}),
          captureBeyondViewport: input.fullPage === true,
          fromSurface: true,
          clip: { x: 0, y: 0, width: cssWidth, height: cssHeight, scale: 1 },
        }
        const fullShot = (await browser.call('Page.captureScreenshot', shotParams, true, { timeoutMs: 60_000 })) as { data?: string }
        if (fullShot.data === undefined) throw new Error('渲染截图返回空数据')
        const bytes = Buffer.from(fullShot.data, 'base64')
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, bytes)

        // 另拍一张 1x JPEG 小图给模型看，避免 2x 大图撑爆多模态上下文。
        await browser.call(
          'Emulation.setDeviceMetricsOverride',
          { width: cssWidth, height: cssHeight, deviceScaleFactor: 1, mobile: false },
        )
        await browser.call('Emulation.setDefaultBackgroundColorOverride', {})
        const previewShot = await browser.screenshot({ format: 'jpeg', quality: 78 })
        return {
          diag,
          preview: { data: previewShot.data, mimeType: 'image/jpeg' },
          pdfWidth: Math.round(cssWidth * scale),
          pdfHeight: Math.round(cssHeight * scale),
        }
      },
      { render: true, width: cssWidth, height: cssHeight },
    )

    if (htmlPath !== undefined) fs.writeFileSync(htmlPath, html, 'utf8')
    fs.rmSync(tempHtml, { force: true })
    const stat = fs.statSync(target)
    return {
      ok: true,
      path: target,
      ...(htmlPath === undefined ? {} : { htmlPath }),
      format,
      width: rendered.pdfWidth,
      height: rendered.pdfHeight,
      bytes: stat.size,
      warnings: rendered.diag.warnings,
      preview: rendered.preview,
    }
  } catch (error) {
    try {
      fs.rmSync(tempHtml, { force: true })
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      path: target,
      format,
      width: cssWidth,
      height: cssHeight,
      bytes: 0,
      warnings: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export function readImageDataUri(filePath: string): string | undefined {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return undefined
    const buf = fs.readFileSync(filePath)
    if (buf.length > 20 * 1024 * 1024) return undefined
    const meta = detectImageMeta(buf)
    return `data:${meta.mimeType};base64,${buf.toString('base64')}`
  } catch {
    return undefined
  }
}
