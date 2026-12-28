/**
 * 「MCP 与技能」页（侧栏入口）。
 *
 * 形态对齐桌面版的「MCP 与技能」页：页头（标题 + 副标题 + 右侧动作）→
 * 标签页（MCP 服务器 / 本地技能，带计数）→ 搜索与工具栏 → 卡片网格。
 * 卡片是「图标块 + 名称 + 说明 + 状态 + 右侧动作」，与「插件」页同一条
 * 视觉流；弹层统一用 `plugins/components` 的 `Modal` / `Button` / `Tag` /
 * `IconTile` / `Switch`，不再另起一套设计系统。
 *
 * 数据来自 Wexora 后端（`mcp.*` / `skillDir.*`，见 `host.ts`）。
 * 视觉走 `--wx-*`（桥接框架的 `--dsw-*`），卡片圆角 12、1px `--wx-border-l2`、
 * 名称 14/22、说明 12/18，亮暗色都成立。
 */

import React from 'react'
import { Button, Modal, Switch, Tag } from '@/features/plugins/components'
import {
  AiSearchBar,
  AiSearchPanel,
  Highlight,
  MatchScore,
  ReasonChips,
} from './AiSearch'
import {
  MARKET_CARD_CSS,
  MarketPanel,
  McpMarketCard,
  SkillMarketCard,
  useMarketActions,
} from './MarketPanel'
import { zh } from './locales'
import type { McpSkillsKey } from './locales'
import type {
  MarketMcpEntry,
  MarketParam,
  MarketSkillEntry,
  McpCreateInput,
  McpPromptInfo,
  McpResourceInfo,
  McpServerView,
  McpSkillsHost,
  McpSkillsSearchResult,
  McpSkillsSearchScope,
  McpToolInfo,
  McpUpdatePatch,
  SkillDirectoryEntry,
} from './host'

type Translate = (key: McpSkillsKey, params?: Record<string, string>) => string

/** 运行 `t(key, params)`：把 `{name}` 之类的占位替换掉。 */
export function formatText(template: string, params?: Record<string, string>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    params[key] !== undefined ? params[key] : match,
  )
}

function translateFactory(locale: string): Translate {
  const table = locale.startsWith('zh') ? zh : undefined
  return (key, params) => {
    const template = table?.[key] ?? zh[key]
    return formatText(template, params)
  }
}

export interface McpSkillsSectionInjected {
  t: Translate
  /** 当前 active locale（`zh` / `en`）。 */
  getLocale: () => string
  host: McpSkillsHost
}

export interface McpSkillsSectionProps extends Partial<McpSkillsSectionInjected> {
  /** 外部深链：直接切到指定页签（如 openPage('mcp-skills', { tab: 'skills' })）。 */
  requestedTab?: string
  requestedTabSeq?: number
}

const CSS = `
/* ------------------------------------------------------------------ 页面骨架
 * 与「智能体」页一致：20px 标题 + 30px 图标 + 下划线页签 + 12px 卡片圆角，
 * 页头 / 搜索 / 页签 / 筛选最多占三行，把高度留给结果列表。 */
.wx-mcp-page{display:flex;flex-direction:column;gap:0;width:100%;height:100%;min-height:0;
  box-sizing:border-box;color:var(--wx-label-primary)}
.wx-mcp-head{display:flex;align-items:center;gap:10px;flex:none;min-width:0}
.wx-mcp-head-mark{display:inline-flex;flex:none;align-items:center;justify-content:center;width:30px;height:30px;
  border-radius:9px;background:var(--wx-bg-layer-1);color:var(--wx-label-secondary)}
.wx-mcp-head-text{min-width:0;flex:1 1 0}
.wx-mcp-title{margin:0;font-size:20px;line-height:28px;font-weight:650;letter-spacing:-.01em;color:var(--wx-label-primary)}
.wx-mcp-intro{margin:2px 0 0;font-size:12.5px;line-height:18px;color:var(--wx-label-tertiary);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wx-mcp-head-actions{margin-left:auto;display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none}
.wx-mcp-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;flex:none;margin-top:12px}
.wx-mcp-search{box-sizing:border-box;flex:1 1 220px;max-width:320px;min-width:180px;height:34px;padding:0 12px;
  border:1px solid var(--wx-border-l2);border-radius:10px;background:var(--wx-bg-layer-1);color:var(--wx-label-primary);
  font:inherit;font-size:13px;outline:none}
.wx-mcp-search::placeholder{color:var(--wx-label-tertiary)}
.wx-mcp-search:focus{border-color:var(--wx-state-business-primary)}
.wx-mcp-toolbar-end{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}

/* ------------------------------------------------------------------ 页签 + 筛选
 * 筛选和排序放在页签同一行，避免多占一整行。 */
.wx-mcp-tabs-row{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;
  flex:none;margin-top:18px;border-bottom:1px solid var(--wx-border-l2)}
.wx-mcp-tabs{display:flex;align-items:center;gap:20px;flex:none}
.wx-mcp-tab{display:inline-flex;align-items:center;gap:8px;height:38px;margin-bottom:-1px;padding:0 2px;border:0;
  border-bottom:2px solid transparent;background:0 0;color:var(--wx-label-tertiary);font:inherit;font-size:15px;
  font-weight:500;line-height:20px;cursor:pointer;white-space:nowrap}
.wx-mcp-tab:hover{color:var(--wx-label-primary)}
.wx-mcp-tab[data-active="true"]{color:var(--wx-label-primary);border-bottom-color:var(--wx-label-primary)}
.wx-mcp-tab:focus-visible{outline:2px solid var(--wx-state-business-primary);outline-offset:2px}
.wx-mcp-count{font-size:12px;line-height:18px;padding:0 8px;border-radius:999px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-tertiary);font-variant-numeric:tabular-nums}
.wx-mcp-tab[data-active="true"] .wx-mcp-count{color:var(--wx-label-secondary)}
.wx-mcp-filterbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;margin-bottom:6px}
.wx-mcp-filter-label{flex:none;font-size:11px;line-height:18px;color:var(--wx-label-caption)}
.wx-mcp-filter-group{display:inline-flex;align-items:center;gap:1px;padding:2px;border-radius:7px;
  background:var(--wx-interactive-hover-solid)}
.wx-mcp-filter{height:22px;padding:0 8px;border:0;border-radius:5px;background:0 0;color:var(--wx-label-secondary);
  font:inherit;font-size:11.5px;line-height:20px;cursor:pointer;white-space:nowrap;
  transition:background var(--wx-duration-fast) var(--wx-ease-in-out),color var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-mcp-filter:hover{color:var(--wx-label-primary)}
.wx-mcp-filter[data-active="true"]{background:var(--wx-bg-layer-1);color:var(--wx-label-primary);font-weight:500;
  box-shadow:0 1px 2px rgba(0,0,0,.07)}
.wx-mcp-filter-spacer{flex:1 1 auto;min-width:0}
.wx-mcp-sort{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:18px;color:var(--wx-label-caption);flex:none}
.wx-mcp-sort select{height:24px;padding:0 4px;border:1px solid var(--wx-border-l1);border-radius:6px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-secondary);font:inherit;font-size:11.5px;outline:none}
.wx-mcp-sort select:focus{border-color:var(--wx-state-business-primary)}
.wx-mcp-banner{box-sizing:border-box;display:flex;align-items:flex-start;gap:8px;padding:7px 10px;border-radius:8px;
  border:1px solid transparent;font-size:12px;line-height:18px;flex:none}
.wx-mcp-banner[data-kind="error"]{color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 8%,transparent);
  border-color:color-mix(in srgb,var(--wx-error) 24%,transparent)}
.wx-mcp-banner[data-kind="ok"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent);
  border-color:color-mix(in srgb,var(--wx-success) 26%,transparent)}

/* ------------------------------------------------------------------ 内容区 */
.wx-mcp-body{display:flex;flex-direction:column;gap:10px;min-height:0;flex:1;margin-top:12px}
.wx-mcp-scroll{flex:1;min-height:0;overflow:auto;padding-bottom:24px;scrollbar-gutter:stable}

/* ------------------------------------------------------------------ 紧凑列表
 * MCP / 技能默认用行列表：一行一项，信息层级和「智能体」页的行列表一致。 */
.wx-mcp-rows{display:flex;flex-direction:column;border:1px solid var(--wx-border-l2);border-radius:12px;
  background:var(--wx-bg-layer-2);overflow:hidden}
.wx-mcp-row{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;min-width:0;cursor:pointer;
  transition:background var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-mcp-row+.wx-mcp-row{border-top:1px solid var(--wx-border-l2)}
.wx-mcp-row:hover{background:var(--wx-bg-layer-1)}
.wx-mcp-row:focus-visible{outline:2px solid var(--wx-brand-primary-new);outline-offset:-2px}
.wx-mcp-row[data-disabled="true"]{opacity:.72}
.wx-mcp-row-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:32px;height:32px;
  border-radius:9px;background:color-mix(in srgb,var(--wx-state-business-primary) 11%,transparent);
  color:var(--wx-state-business-primary)}
.wx-mcp-row[data-kind="skill"] .wx-mcp-row-icon{background:color-mix(in srgb,var(--wx-success) 11%,transparent);
  color:var(--wx-success)}
.wx-mcp-row-main{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}
.wx-mcp-row-title-row{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.wx-mcp-row-name{font-size:13.5px;line-height:20px;font-weight:600;color:var(--wx-label-primary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-mcp-row-meta{font-size:11.5px;line-height:17px;color:var(--wx-label-tertiary);min-width:0;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--wx-font-mono)}
.wx-mcp-row-meta[data-plain="true"]{font-family:inherit}
.wx-mcp-row-reasons{margin-top:2px}
.wx-mcp-row-side{display:flex;align-items:center;gap:8px;flex:none;padding-top:1px}
.wx-mcp-row-acts{display:inline-flex;align-items:center;gap:1px}
.wx-mcp-state{display:inline-flex;flex:none;align-items:center;gap:5px;height:18px;padding:0 6px;border-radius:999px;
  font-size:10.5px;line-height:17px;color:var(--wx-label-secondary);background:var(--wx-bg-layer-1);white-space:nowrap}
.wx-mcp-state[data-state="ready"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent)}
.wx-mcp-state[data-state="error"]{color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 10%,transparent)}
.wx-mcp-state[data-state="disabled"]{color:var(--wx-label-caption)}
.wx-mcp-dot{width:5px;height:5px;border-radius:50%;background:currentColor}
.wx-mcp-act{height:24px;padding:0 7px;border:0;border-radius:6px;background:0 0;color:var(--wx-label-secondary);
  font-family:inherit;font-size:11.5px;line-height:22px;cursor:pointer;white-space:nowrap;
  transition:background var(--wx-duration-fast) var(--wx-ease-in-out),color var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-mcp-act:hover:not(:disabled){background:var(--wx-interactive-bg-hover);color:var(--wx-label-primary)}
.wx-mcp-act:disabled{opacity:.45;cursor:default}
.wx-mcp-act[data-danger="true"]:hover:not(:disabled){color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 10%,transparent)}
.wx-mcp-chip{display:inline-block;max-width:200px;height:18px;padding:0 6px;border-radius:5px;
  background:var(--wx-bg-layer-1);color:var(--wx-label-secondary);font-size:10.5px;line-height:18px;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;vertical-align:top}
.wx-mcp-chip[data-tone="beta"]{color:var(--wx-state-business-primary);background:color-mix(in srgb,var(--wx-state-business-primary) 10%,transparent)}
.wx-mcp-chip[data-tone="success"]{color:var(--wx-success);background:color-mix(in srgb,var(--wx-success) 10%,transparent)}
.wx-mcp-chip[data-tone="warn"]{color:var(--wx-warn);background:color-mix(in srgb,var(--wx-warn) 12%,transparent)}
.wx-mcp-chip[data-tone="error"]{color:var(--wx-error);background:color-mix(in srgb,var(--wx-error) 10%,transparent)}
.wx-mcp-mark{background:color-mix(in srgb,var(--wx-warn) 26%,transparent);color:inherit;border-radius:3px;padding:0 1px}

/* ------------------------------------------------------------------ 卡片（市场用）
 * 与行列表同一条视觉流：12px 圆角、layer-2 背景、14/16 内边距。 */
.wx-mcp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:12px;align-content:start}
.wx-mcp-card{position:relative;display:flex;flex-direction:column;min-width:0;padding:14px 16px;border:1px solid var(--wx-border-l2);
  border-radius:12px;background:var(--wx-bg-layer-2);color:inherit;font:inherit;text-align:left;cursor:pointer;
  transition:border-color var(--wx-duration-fast) var(--wx-ease-in-out),background var(--wx-duration-fast) var(--wx-ease-in-out)}
.wx-mcp-card:hover{border-color:var(--wx-border-l3);background:var(--wx-bg-layer-1)}
.wx-mcp-card[data-kind^="market"]{cursor:default}
.wx-mcp-card:focus-visible{outline:2px solid var(--wx-brand-primary-new);outline-offset:2px}
.wx-mcp-card-top{display:flex;align-items:flex-start;gap:10px;min-width:0}
.wx-mcp-card-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;width:32px;height:32px;
  border-radius:9px;background:color-mix(in srgb,var(--wx-state-business-primary) 11%,transparent);
  color:var(--wx-state-business-primary)}
.wx-mcp-card[data-kind="skill"] .wx-mcp-card-icon,
.wx-mcp-card[data-kind="market-skill"] .wx-mcp-card-icon{background:color-mix(in srgb,var(--wx-success) 11%,transparent);
  color:var(--wx-success)}
.wx-mcp-card-title{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.wx-mcp-name{font-size:14px;line-height:20px;font-weight:600;color:var(--wx-label-primary);overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.wx-mcp-sub{font-size:11px;line-height:16px;color:var(--wx-label-tertiary);font-family:var(--wx-font-mono);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-mcp-desc{margin:8px 0 0;font-size:12.5px;line-height:19px;color:var(--wx-label-tertiary);overflow:hidden;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere;min-height:38px}
.wx-mcp-card-foot{display:flex;align-items:center;gap:8px;margin-top:10px;padding-top:8px;
  border-top:1px solid var(--wx-border-l1);min-height:26px}
.wx-mcp-card-foot .wx-mcp-meta{flex:1 1 auto;min-width:0;overflow:hidden}
.wx-mcp-card-foot .wx-mcp-acts{flex:none}
.wx-mcp-meta{display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;line-height:16px;
  color:var(--wx-label-caption);flex-wrap:wrap}
.wx-mcp-acts{margin-left:auto;display:inline-flex;align-items:center;gap:1px}
.wx-mcp-act[data-primary="true"]{padding:0 12px;background:var(--wx-state-business-primary);color:#fff;font-weight:500}
.wx-mcp-act[data-primary="true"]:hover:not(:disabled){background:var(--wx-state-business-primary);filter:brightness(1.08);color:#fff}
.wx-mcp-act[data-primary="true"]:disabled{opacity:.4}

/* ------------------------------------------------------------------ 空态 / 骨架 */
.wx-mcp-empty{box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:7px;
  padding:32px 20px;border:1px dashed var(--wx-border-l2);border-radius:12px;text-align:center;
  background:var(--wx-bg-layer-1)}
.wx-mcp-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:9px;
  border:1px solid var(--wx-border-l1);background:var(--wx-bg-layer-1);color:var(--wx-label-tertiary)}
.wx-mcp-empty-title{margin:0;font-size:13.5px;line-height:20px;font-weight:600;color:var(--wx-label-primary)}
.wx-mcp-empty-hint{margin:0;max-width:440px;font-size:12px;line-height:18px;color:var(--wx-label-tertiary)}
.wx-mcp-empty-actions{display:inline-flex;gap:8px;margin-top:2px;flex-wrap:wrap;justify-content:center}
.wx-mcp-skeletons{display:flex;flex-direction:column;gap:8px}
.wx-mcp-skeleton{height:58px;border-radius:10px;border:1px solid var(--wx-border-l1);
  background:linear-gradient(90deg,var(--wx-bg-layer-1) 0%,var(--wx-bg-layer-3) 50%,var(--wx-bg-layer-1) 100%);
  background-size:200% 100%;animation:wx-mcp-shimmer 1.4s ease-in-out infinite}
@keyframes wx-mcp-shimmer{0%{background-position:100% 0}100%{background-position:-100% 0}}

/* ------------------------------------------------------------------ 表单 / 详情弹层 */
.wx-mcp-form{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.wx-mcp-form .full{grid-column:1/-1}
.wx-mcp-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.wx-mcp-label{font-size:12px;line-height:16px;color:var(--wx-label-secondary)}
.wx-mcp-input,.wx-mcp-select,.wx-mcp-textarea{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:1px solid var(--wx-border-l2);
  border-radius:8px;background:var(--wx-bg-layer-1);color:var(--wx-label-primary);font:inherit;font-size:13px;outline:none}
.wx-mcp-select{appearance:auto}
.wx-mcp-textarea{height:auto;min-height:64px;padding:8px 10px;resize:vertical;font-family:var(--wx-font-mono);
  font-size:12px;line-height:18px}
.wx-mcp-input:focus,.wx-mcp-select:focus,.wx-mcp-textarea:focus{border-color:var(--wx-state-business-primary)}
.wx-mcp-field-hint{margin:0;font-size:11px;line-height:16px;color:var(--wx-label-caption)}
.wx-mcp-switch-row{display:flex;align-items:flex-start;gap:10px}
.wx-mcp-switch-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.wx-mcp-switch-title{font-size:13px;line-height:20px;color:var(--wx-label-primary)}
.wx-mcp-danger{color:var(--wx-error);border-color:color-mix(in srgb,var(--wx-error) 32%,transparent)}
.wx-mcp-danger:hover:not(:disabled){background:color-mix(in srgb,var(--wx-error) 10%,transparent);border-color:color-mix(in srgb,var(--wx-error) 48%,transparent)}
.wx-mcp-status{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:16px;color:var(--wx-label-secondary)}
.wx-mcp-status[data-state="ready"]{color:var(--wx-success)}
.wx-mcp-status[data-state="error"]{color:var(--wx-error)}
.wx-mcp-section{display:flex;flex-direction:column;gap:6px;min-width:0}
.wx-mcp-section-head{display:flex;align-items:baseline;gap:8px}
.wx-mcp-section-title{margin:0;font-size:13px;line-height:20px;font-weight:600;color:var(--wx-label-primary)}
.wx-mcp-section-count{font-size:11px;line-height:16px;color:var(--wx-label-caption);font-variant-numeric:tabular-nums}
.wx-mcp-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;border:1px solid var(--wx-border-l1);
  border-radius:8px;overflow:hidden;max-height:220px;overflow-y:auto}
.wx-mcp-list>li{display:flex;align-items:baseline;gap:8px;padding:7px 10px;font-size:12px;line-height:18px}
.wx-mcp-list>li+li{border-top:1px solid var(--wx-border-l1)}
.wx-mcp-list-name{flex:none;font-family:var(--wx-font-mono);color:var(--wx-label-primary);overflow-wrap:anywhere}
.wx-mcp-list-desc{min-width:0;color:var(--wx-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wx-mcp-code{margin:0;padding:12px;border:1px solid var(--wx-border-l1);border-radius:8px;background:var(--wx-code-block);
  color:var(--wx-label-secondary);font-family:var(--wx-font-mono);font-size:11.5px;line-height:18px;
  white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto}
.wx-mcp-skill-content{margin:0;padding:12px;border:1px solid var(--wx-border-l1);border-radius:8px;background:var(--wx-code-block);
  color:var(--wx-label-secondary);font-family:var(--wx-font-mono);font-size:12px;line-height:19px;
  white-space:pre-wrap;overflow-wrap:anywhere;max-height:52vh;overflow:auto}
.wx-mcp-path{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-tertiary);overflow-wrap:anywhere;
  font-family:var(--wx-font-mono)}
.wx-mcp-hint{margin:0;font-size:12px;line-height:18px;color:var(--wx-label-tertiary)}
@media (max-width:1100px){.wx-mcp-optional{display:none}}
@media (max-width:720px){
  .wx-mcp-head{flex-wrap:wrap}
  .wx-mcp-head-actions{width:100%;margin-left:0}
  .wx-mcp-title{font-size:19px;line-height:26px}
  .wx-mcp-form{grid-template-columns:minmax(0,1fr)}
  .wx-mcp-tabs-row{align-items:flex-start;gap:6px}
  .wx-mcp-tabs{gap:16px}
  .wx-mcp-filterbar{width:100%;margin-left:0;margin-bottom:8px}
  .wx-mcp-row{flex-wrap:wrap}
  .wx-mcp-row-side{width:100%;justify-content:flex-end;padding-left:42px}
}
@media (prefers-reduced-motion:reduce){
  .wx-mcp-page *,.wx-mcp-card,.wx-mcp-row,.wx-mcp-skeleton{animation:none!important;transition:none!important}
}
`
/** 状态 → 圆点 / 文案。颜色全部走 token，暗色自动跟随。 */
function statusMeta(t: Translate, row: McpServerView): { label: string; state: 'ready' | 'error' | 'unknown' | 'disabled' } {
  if (!row.enabled) return { label: t('statusDisabled'), state: 'disabled' }
  switch (row.status) {
    case 'ready':
      return {
        label: `${t('statusReady')}${row.tool_count > 0 ? ` · ${row.tool_count} ${t('tools')}` : ''}`,
        state: 'ready',
      }
    case 'error':
      return { label: t('statusError'), state: 'error' }
    default:
      return { label: t('statusUnknown'), state: 'unknown' }
  }
}

function transportLabel(row: McpServerView): string {
  return row.transport === 'stdio' ? 'stdio' : 'http'
}

function targetLabel(row: McpServerView): string {
  if (row.transport === 'stdio') {
    return [row.command, ...row.args].filter((item) => item.length > 0).join(' ') || '—'
  }
  return row.url.length > 0 ? row.url : '—'
}

/** `KEY=value` / `KEY: value` 逐行解析；有非法行时返回 null。 */
export function parsePairs(text: string): Record<string, string> | null {
  const out: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const match = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]\s*(.*)$/u.exec(line)
    if (match === null) return null
    out[match[1]!] = (match[2] ?? '').trim()
  }
  return out
}

function formatPairs(values: Record<string, string>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
}

export function splitList(text: string): string[] {
  return text
    .split(/[\s,，]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === 'backend-unavailable') return zh['unavailable']
    return error.message
  }
  return String(error)
}

const AI_RECENT_KEY = 'wexora.mcpSkills.aiSearch.recent'

/** 最近搜索只留 6 条，读写都兜底（隐私模式 / 存储被清都不影响页面）。 */
function readAiRecent(): string[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(AI_RECENT_KEY)
    if (raw === null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, 6)
  } catch {
    return []
  }
}

function writeAiRecent(values: string[]): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(AI_RECENT_KEY, JSON.stringify(values))
  } catch {
    /* 存储不可用时静默忽略 */
  }
}

interface McpFormValues {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command: string
  args: string
  url: string
  headers: string
  env: string
  authType: 'none' | 'bearer'
  bearerToken: string
  allowedTools: string
  note: string
  enabled: boolean
}

/** 表单提交给父组件的结构（headers/env 已解析成 map）。 */
interface McpFormResult {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command: string
  args: string[]
  url: string
  headers: Record<string, string>
  env: Record<string, string>
  auth?: { type: 'bearer'; token: string }
  allowedTools: string[]
  note: string
  enabled: boolean
}

/** 市场条目 → MCP 表单的预填值（「配置」按钮用）。 */
function marketEntryToServer(entry: MarketMcpEntry): McpServerView {
  // 保留 sse：后端 McpSession.forSse 已实现，降级成 http 会导致握手必失败。
  const transport = entry.transport === 'sse'
    ? 'sse'
    : entry.transport === 'unknown'
      ? (entry.command.length > 0 ? 'stdio' : 'http')
      : entry.transport
  const location = transport === 'stdio' ? 'env' : 'header'
  const required = entry.requiredParams.filter((param) => param.required && param.location === location)
  const headers = { ...entry.headers }
  const env = { ...entry.env }
  // 把必填项的 key 直接预填进对应输入框，用户才知道填 header 还是 env。
  for (const param of required) {
    const target = location === 'env' ? env : headers
    if (target[param.name] === undefined) target[param.name] = param.default ?? ''
  }
  return {
    id: `market:${entry.id}`,
    name: entry.name,
    transport,
    command: entry.command,
    args: entry.args,
    url: entry.url,
    headers,
    env,
    enabled: true,
    status: 'unknown',
    tools: [],
    allowedTools: [],
    last_error: '',
    note: `来自${entry.source === 'modelscope' ? '魔搭社区' : 'Hugging Face'} · ${entry.id}`,
    category: entry.category,
    builtin: false,
    created_at: 0,
    updated_at: 0,
    tool_count: 0,
    requiredParams: entry.requiredParams,
  }
}

function initialValues(server: McpServerView | undefined): McpFormValues {
  if (server === undefined) {
    return {
      name: '',
      transport: 'stdio',
      command: '',
      args: '',
      url: '',
      headers: '',
      env: '',
      authType: 'none',
      bearerToken: '',
      allowedTools: '',
      note: '',
      enabled: true,
    }
  }
  return {
    name: server.name,
    transport: server.transport,
    command: server.command,
    args: server.args.join(' '),
    url: server.url,
    headers: formatPairs(server.headers),
    env: formatPairs(server.env),
    authType: server.auth?.type === 'bearer' ? 'bearer' : 'none',
    bearerToken: '',
    allowedTools: server.allowedTools.join(', '),
    note: server.note,
    enabled: server.enabled,
  }
}

const hintStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 12,
  lineHeight: '18px',
  color: 'var(--wx-label-tertiary)',
}

function PlugIcon(props: { size?: number }): React.ReactNode {
  const size = props.size ?? 20
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7ZM12 16v5"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function SkillIcon(props: { size?: number }): React.ReactNode {
  const size = props.size ?? 20
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M6 3h8l4 4v14H6V3Zm8 0v4h4M9 12h6M9 16h4"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 页头图标：把「插件」与「技能」叠在一起，强调这是一个能力中心。 */
function PageMarkIcon(): React.ReactNode {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M8 3.5v3M15 3.5v3M6.4 6.5h10.2v3.7a5.1 5.1 0 0 1-10.2 0V6.5ZM11.5 15.4v2.2"
        stroke="currentColor"
        strokeWidth={1.55}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M4 18.5h7.5M17.5 14.5l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1 1-2.6Z"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity=".65"
      />
    </svg>
  )
}

function EmptyState(props: {
  icon: React.ReactNode
  title: string
  hint?: string
  actions?: React.ReactNode
}): React.ReactNode {
  return (
    <div className="wx-mcp-empty">
      <span className="wx-mcp-empty-icon">{props.icon}</span>
      <p className="wx-mcp-empty-title">{props.title}</p>
      {props.hint !== undefined && props.hint.length > 0 && (
        <p className="wx-mcp-empty-hint">{props.hint}</p>
      )}
      {props.actions === undefined ? null : <div className="wx-mcp-empty-actions">{props.actions}</div>}
    </div>
  )
}

function Banner(props: { kind: 'ok' | 'error'; children: React.ReactNode }): React.ReactNode {
  return (
    <div className="wx-mcp-banner" data-kind={props.kind} role={props.kind === 'error' ? 'alert' : 'status'}>
      {props.children}
    </div>
  )
}

/** 新建 / 编辑 MCP：传输、地址或命令、请求头、环境变量、允许的工具、启用。 */
function McpFormModal(props: {
  t: Translate
  mode: 'create' | 'edit'
  server?: McpServerView
  onClose: () => void
  onSubmit: (result: McpFormResult) => Promise<void>
}): React.ReactNode {
  const { t, mode, server } = props
  const [values, setValues] = React.useState<McpFormValues>(() => initialValues(server))
  const [error, setError] = React.useState('')
  const [saving, setSaving] = React.useState(false)

  const update = <K extends keyof McpFormValues>(key: K, value: McpFormValues[K]): void => {
    setValues((current) => ({ ...current, [key]: value }))
  }

  const submit = async (): Promise<void> => {
    const name = values.name.trim()
    if (name.length === 0) {
      setError(t('invalid'))
      return
    }
    if (values.transport === 'stdio' && values.command.trim().length === 0) {
      setError(t('invalid'))
      return
    }
    if ((values.transport === 'http' || values.transport === 'sse') && values.url.trim().length === 0) {
      setError(t('invalid'))
      return
    }
    const headers = parsePairs(values.headers)
    if (headers === null) {
      setError(t('invalidHeaders'))
      return
    }
    const env = parsePairs(values.env)
    if (env === null) {
      setError(t('invalidEnv'))
      return
    }
    setSaving(true)
    setError('')
    try {
      await props.onSubmit({
        name,
        transport: values.transport,
        command: values.transport === 'stdio' ? values.command.trim() : '',
        args: values.transport === 'stdio' ? splitList(values.args) : [],
        url: values.transport === 'stdio' ? '' : values.url.trim(),
        headers,
        env,
        ...(values.authType === 'bearer' && values.bearerToken.trim().length > 0
          ? { auth: { type: 'bearer' as const, token: values.bearerToken.trim() } }
          : {}),
        allowedTools: splitList(values.allowedTools),
        note: values.note.trim(),
        enabled: values.enabled,
      })
      props.onClose()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open
      title={mode === 'edit' ? t('editTitle') : t('add')}
      closeLabel={t('cancel')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose} disabled={saving}>{t('cancel')}</Button>
          <Button primary disabled={saving} onClick={() => void submit()}>
            {saving ? t('saving') : mode === 'edit' ? t('save') : t('addServer')}
          </Button>
        </>
      }
    >
      <div className="wx-mcp-form">
        <label className="wx-mcp-field full">
          <span className="wx-mcp-label">{t('name')}</span>
          <input
            className="wx-mcp-input"
            value={values.name}
            placeholder={t('name')}
            autoFocus
            onChange={(event) => update('name', event.target.value)}
          />
        </label>
        <label className="wx-mcp-field">
          <span className="wx-mcp-label">{t('transport')}</span>
          <select
            className="wx-mcp-select"
            value={values.transport}
            onChange={(event) => {
              const next = event.target.value
              update('transport', next === 'http' || next === 'sse' ? next : 'stdio')
            }}
          >
            <option value="stdio">stdio</option>
            <option value="http">streamable-http</option>
            <option value="sse">sse</option>
          </select>
        </label>
        <label className="wx-mcp-field">
          <span className="wx-mcp-label">{t('note')}</span>
          <input
            className="wx-mcp-input"
            value={values.note}
            placeholder={t('notePlaceholder')}
            onChange={(event) => update('note', event.target.value)}
          />
        </label>
        {values.transport === 'stdio' ? (
          <>
            <label className="wx-mcp-field">
              <span className="wx-mcp-label">{t('command')}</span>
              <input
                className="wx-mcp-input"
                value={values.command}
                placeholder={t('command')}
                onChange={(event) => update('command', event.target.value)}
              />
            </label>
            <label className="wx-mcp-field">
              <span className="wx-mcp-label">{t('args')}</span>
              <input
                className="wx-mcp-input"
                value={values.args}
                placeholder={t('args')}
                onChange={(event) => update('args', event.target.value)}
              />
            </label>
          </>
        ) : (
          <label className="wx-mcp-field full">
            <span className="wx-mcp-label">{t('url')}</span>
            <input
              className="wx-mcp-input"
              value={values.url}
              placeholder={t('url')}
              onChange={(event) => update('url', event.target.value)}
            />
          </label>
        )}
        {values.transport !== 'stdio' && (
          <label className="wx-mcp-field full">
            <span className="wx-mcp-label">{t('headers')}</span>
            <textarea
              className="wx-mcp-textarea"
              value={values.headers}
              placeholder={'Authorization=Bearer …'}
              onChange={(event) => update('headers', event.target.value)}
            />
            <span className="wx-mcp-field-hint">{t('headersHint')}</span>
          </label>
        )}
        {values.transport === 'stdio' && (
          <label className="wx-mcp-field full">
            <span className="wx-mcp-label">{t('env')}</span>
            <textarea
              className="wx-mcp-textarea"
              value={values.env}
              placeholder={'GITHUB_TOKEN=…'}
              onChange={(event) => update('env', event.target.value)}
            />
            <span className="wx-mcp-field-hint">{t('envHint')}</span>
          </label>
        )}
        {server?.requiredParams !== undefined && server.requiredParams.length > 0 && (
          <div className="wx-mcp-field full">
            <span className="wx-mcp-label">{t('marketRequiredParams')}</span>
            <span className="wx-mcp-field-hint">
              {server.requiredParams.map((param: MarketParam) =>
                `${param.name}（${param.location === 'env' ? 'env' : 'header'}${param.required ? ' · required' : ''}${param.default ? ` · 默认 ${param.default}` : ''}）`,
              ).join('；')}
            </span>
          </div>
        )}
        {values.transport !== 'stdio' && (
          <>
            <label className="wx-mcp-field">
              <span className="wx-mcp-label">{t('marketAuthType')}</span>
              <select
                className="wx-mcp-select"
                value={values.authType}
                onChange={(event) => update('authType', event.target.value === 'bearer' ? 'bearer' : 'none')}
              >
                <option value="none">none</option>
                <option value="bearer">bearer</option>
              </select>
            </label>
            {values.authType === 'bearer' && (
              <label className="wx-mcp-field">
                <span className="wx-mcp-label">{t('marketBearerToken')}</span>
                <input
                  className="wx-mcp-input"
                  type="password"
                  value={values.bearerToken}
                  placeholder="Bearer token（仅存本机凭据库）"
                  onChange={(event) => update('bearerToken', event.target.value)}
                />
              </label>
            )}
          </>
        )}
        <label className="wx-mcp-field full">
          <span className="wx-mcp-label">{t('allowedTools')}</span>
          <input
            className="wx-mcp-input"
            value={values.allowedTools}
            placeholder={t('allowedTools')}
            onChange={(event) => update('allowedTools', event.target.value)}
          />
          <span className="wx-mcp-field-hint">{t('allowedToolsHint')}</span>
        </label>
        <div className="wx-mcp-switch-row full">
          <Switch
            checked={values.enabled}
            onChange={(next) => update('enabled', next)}
            label={formatText(t('enabledToggle'), { name: values.name.trim() || t('add') })}
          />
          <div className="wx-mcp-switch-text">
            <span className="wx-mcp-switch-title">{t('enabled')}</span>
            <span className="wx-mcp-field-hint">{t('enabledHint')}</span>
          </div>
        </div>
      </div>
      {error.length > 0 && <Banner kind="error">{error}</Banner>}
    </Modal>
  )
}

/** 从标准 mcpServers JSON 批量导入（没有批量 RPC，逐条 create）。 */
function JsonImportModal(props: {
  t: Translate
  onClose: () => void
  onSubmit: (text: string) => Promise<void>
}): React.ReactNode {
  const { t } = props
  const [text, setText] = React.useState('')
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const submit = async (): Promise<void> => {
    if (text.trim().length === 0) {
      setError(t('invalidJson'))
      return
    }
    setBusy(true)
    setError('')
    try {
      await props.onSubmit(text)
      props.onClose()
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      title={t('jsonTitle')}
      closeLabel={t('cancel')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onClose} disabled={busy}>{t('cancel')}</Button>
          <Button primary disabled={busy} onClick={() => void submit()}>
            {busy ? t('saving') : t('importJson')}
          </Button>
        </>
      }
    >
      <p style={hintStyle}>{t('importHint')}</p>
      <textarea
        className="wx-mcp-textarea"
        style={{ minHeight: 220 }}
        value={text}
        placeholder={t('jsonPlaceholder')}
        spellCheck={false}
        onChange={(event) => setText(event.target.value)}
      />
      {error.length > 0 && <Banner kind="error">{error}</Banner>}
    </Modal>
  )
}

function ServerCard(props: {
  t: Translate
  server: McpServerView
  busy?: 'test' | 'refresh'
  score?: number
  reasons?: string[]
  matchedTerms?: string[]
  onOpen: () => void
  onTest: () => void
  onRefresh: () => void
  onEdit: () => void
  onRemove: () => void
}): React.ReactNode {
  const { t, server } = props
  const meta = statusMeta(t, server)
  const disabled = props.busy !== undefined
  const target = targetLabel(server)
  const percent = props.score === undefined ? 0 : Math.round(props.score * 100)
  const metaText = [
    transportLabel(server),
    server.builtin ? t('inherited') : '',
    server.tool_count > 0 ? `${server.tool_count} ${t('tools')}` : '',
    target,
  ].filter((item) => item.length > 0).join(' · ')
  return (
    <div
      className="wx-mcp-row"
      data-kind="mcp"
      data-disabled={!server.enabled}
      role="button"
      tabIndex={0}
      aria-label={server.name}
      onClick={props.onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          props.onOpen()
        }
      }}
    >
      <span className="wx-mcp-row-icon" aria-hidden="true"><PlugIcon size={17} /></span>
      <div className="wx-mcp-row-main">
        <div className="wx-mcp-row-title-row">
          <span className="wx-mcp-row-name" title={server.name}>
            <Highlight text={server.name} terms={props.matchedTerms} />
          </span>
          <span className="wx-mcp-state" data-state={meta.state}>
            <span className="wx-mcp-dot" />
            {meta.label}
          </span>
          {props.score !== undefined && (
            <MatchScore score={props.score} label={t('aiMatch', { value: String(percent) })} />
          )}
        </div>
        <span className="wx-mcp-row-meta" title={metaText}>
          <Highlight text={metaText} terms={props.matchedTerms} />
        </span>
        {server.note.length > 0 && <span className="wx-mcp-row-meta" data-plain="true" title={server.note}>{server.note}</span>}
        {props.reasons !== undefined && props.reasons.length > 0 && <ReasonChips reasons={props.reasons} />}
      </div>
      <div className="wx-mcp-row-side">
        <div className="wx-mcp-row-acts" onClick={(event) => event.stopPropagation()}>
          <button type="button" className="wx-mcp-act" disabled={disabled} onClick={props.onTest}>
            {props.busy === 'test' ? t('testing') : t('test')}
          </button>
          <button type="button" className="wx-mcp-act" disabled={disabled} onClick={props.onRefresh}>
            {props.busy === 'refresh' ? t('loading') : t('refresh')}
          </button>
          <button type="button" className="wx-mcp-act" disabled={disabled} onClick={props.onEdit}>
            {t('edit')}
          </button>
          {server.builtin ? null : (
            <button
              type="button"
              className="wx-mcp-act"
              data-danger="true"
              disabled={disabled}
              onClick={props.onRemove}
            >
              {t('remove')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

function SkillCard(props: {
  t: Translate
  skill: SkillDirectoryEntry
  score?: number
  reasons?: string[]
  matchedTerms?: string[]
  onOpen: () => void
  onRemove: () => void
}): React.ReactNode {
  const { t, skill } = props
  const fileName = skill.path.split(/[\\/]/u).pop() ?? skill.name
  const percent = props.score === undefined ? 0 : Math.round(props.score * 100)
  const description = skill.description.length > 0 ? skill.description : skill.path
  return (
    <div
      className="wx-mcp-row"
      data-kind="skill"
      role="button"
      tabIndex={0}
      aria-label={skill.name}
      onClick={props.onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          props.onOpen()
        }
      }}
    >
      <span className="wx-mcp-row-icon" aria-hidden="true"><SkillIcon size={17} /></span>
      <div className="wx-mcp-row-main">
        <div className="wx-mcp-row-title-row">
          <span className="wx-mcp-row-name" title={skill.name}>
            <Highlight text={skill.name} terms={props.matchedTerms} />
          </span>
          <span className="wx-mcp-state" data-state="ready">
            <span className="wx-mcp-dot" />
            {t('skillReady')}
          </span>
          <span className="wx-mcp-chip">{skill.source === 'directory' ? 'SKILL.md' : '.md'}</span>
          {props.score !== undefined && (
            <MatchScore score={props.score} label={t('aiMatch', { value: String(percent) })} />
          )}
        </div>
        {skill.description.length > 0 ? (
          <>
            <span className="wx-mcp-row-meta" data-plain="true" title={skill.description}>
              <Highlight text={skill.description} terms={props.matchedTerms} />
            </span>
            <span className="wx-mcp-row-meta" title={skill.path}>{fileName}</span>
          </>
        ) : (
          <span className="wx-mcp-row-meta" title={skill.path}>
            <Highlight text={skill.path} terms={props.matchedTerms} />
          </span>
        )}
        {props.reasons !== undefined && props.reasons.length > 0 && <ReasonChips reasons={props.reasons} />}
      </div>
      <div className="wx-mcp-row-side">
        <div className="wx-mcp-row-acts" onClick={(event) => event.stopPropagation()}>
          <button type="button" className="wx-mcp-act" onClick={props.onOpen}>{t('view')}</button>
          <button type="button" className="wx-mcp-act" data-danger="true" onClick={props.onRemove}>
            {t('remove')}
          </button>
        </div>
      </div>
    </div>
  )
}

interface McpDetailData {
  loading: boolean
  resources?: McpResourceInfo[]
  prompts?: McpPromptInfo[]
  error?: string
}

/** 详情：状态 / 启用开关 / 工具 / 资源 / 提示词 / 配置 JSON。 */
function McpDetailModal(props: {
  t: Translate
  server: McpServerView
  detail: McpDetailData
  action?: 'test' | 'refresh'
  onTest: () => void
  onRefresh: () => void
  onEdit: () => void
  onToggleEnabled: (next: boolean) => void
  onClose: () => void
}): React.ReactNode {
  const { t, server, detail } = props
  const meta = statusMeta(t, server)
  const busy = props.action !== undefined
  return (
    <Modal
      open
      title={server.name}
      closeLabel={t('close')}
      onClose={props.onClose}
      footer={
        <>
          <Button onClick={props.onTest} disabled={busy}>
            {props.action === 'test' ? t('testing') : t('testConnection')}
          </Button>
          <Button onClick={props.onRefresh} disabled={busy}>
            {props.action === 'refresh' ? t('loading') : t('refresh')}
          </Button>
          <Button primary onClick={props.onEdit} disabled={busy}>{t('edit')}</Button>
        </>
      }
    >
      <div className="wx-mcp-meta">
        <Tag>{transportLabel(server)}</Tag>
        {server.builtin && <Tag beta>{t('inherited')}</Tag>}
        <span className="wx-mcp-status" data-state={meta.state}>
          <span className="wx-mcp-dot" data-state={meta.state} />
          {meta.label}
        </span>
      </div>
      <p className="wx-mcp-path">{targetLabel(server)}</p>
      <div className="wx-mcp-switch-row">
        <Switch
          checked={server.enabled}
          onChange={props.onToggleEnabled}
          label={formatText(t('enabledToggle'), { name: server.name })}
        />
        <div className="wx-mcp-switch-text">
          <span className="wx-mcp-switch-title">{t('enabled')}</span>
          <span className="wx-mcp-field-hint">{t('enabledHint')}</span>
        </div>
      </div>
      {detail.error !== undefined && detail.error.length > 0 && (
        <Banner kind="error">{detail.error}</Banner>
      )}

      <section className="wx-mcp-section">
        <div className="wx-mcp-section-head">
          <h4 className="wx-mcp-section-title">{t('detailTools')}</h4>
          <span className="wx-mcp-section-count">{server.tools.length}</span>
        </div>
        {server.tools.length === 0 ? (
          <p className="wx-mcp-hint">{t('noTools')}</p>
        ) : (
          <ul className="wx-mcp-list">
            {server.tools.map((tool: McpToolInfo) => (
              <li key={tool.name}>
                <span className="wx-mcp-list-name">{tool.name}</span>
                {tool.description !== undefined && tool.description.length > 0 && (
                  <span className="wx-mcp-list-desc" title={tool.description}>{tool.description}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="wx-mcp-section">
        <div className="wx-mcp-section-head">
          <h4 className="wx-mcp-section-title">{t('resources')}</h4>
          <span className="wx-mcp-section-count">{(detail.resources ?? []).length}</span>
        </div>
        {detail.loading ? (
          <p className="wx-mcp-hint">{t('loading')}</p>
        ) : (detail.resources ?? []).length === 0 ? (
          <p className="wx-mcp-hint">{t('resourcesEmpty')}</p>
        ) : (
          <ul className="wx-mcp-list">
            {(detail.resources ?? []).map((item) => (
              <li key={item.uri}>
                <span className="wx-mcp-list-name">{item.name}</span>
                <span className="wx-mcp-list-desc" title={item.uri}>{item.uri}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="wx-mcp-section">
        <div className="wx-mcp-section-head">
          <h4 className="wx-mcp-section-title">{t('prompts')}</h4>
          <span className="wx-mcp-section-count">{(detail.prompts ?? []).length}</span>
        </div>
        {detail.loading ? (
          <p className="wx-mcp-hint">{t('loading')}</p>
        ) : (detail.prompts ?? []).length === 0 ? (
          <p className="wx-mcp-hint">{t('promptsEmpty')}</p>
        ) : (
          <ul className="wx-mcp-list">
            {(detail.prompts ?? []).map((item) => (
              <li key={item.name}>
                <span className="wx-mcp-list-name">{item.name}</span>
                {item.description !== undefined && item.description.length > 0 && (
                  <span className="wx-mcp-list-desc" title={item.description}>{item.description}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="wx-mcp-section">
        <div className="wx-mcp-section-head">
          <h4 className="wx-mcp-section-title">{t('configJson')}</h4>
        </div>
        <pre className="wx-mcp-code">{JSON.stringify(server, null, 2)}</pre>
      </section>
    </Modal>
  )
}

function asStringMap(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'string') out[key] = item
  }
  return out
}

/** 表单结果 → `mcp.create` 的入参（只带该传输需要的字段）。 */
export function toCreateInput(result: McpFormResult): McpCreateInput {
  const input: McpCreateInput = { name: result.name, transport: result.transport }
  if (result.transport === 'stdio') {
    input.command = result.command
    if (result.args.length > 0) input.args = result.args
    if (Object.keys(result.env).length > 0) input.env = result.env
  } else {
    input.url = result.url
    if (Object.keys(result.headers).length > 0) input.headers = result.headers
    if (result.auth !== undefined) input.auth = result.auth
  }
  if (result.allowedTools.length > 0) input.allowedTools = result.allowedTools
  if (result.note.length > 0) input.note = result.note
  if (!result.enabled) input.enabled = false
  return input
}

/** 表单结果 → `mcp.update` 的 patch（全字段显式提交，避免残留旧传输参数）。 */
export function toUpdatePatch(result: McpFormResult): McpUpdatePatch {
  return {
    name: result.name,
    transport: result.transport,
    command: result.command,
    args: result.args,
    url: result.url,
    headers: result.headers,
    env: result.env,
    ...(result.auth === undefined ? {} : { auth: result.auth }),
    allowedTools: result.allowedTools,
    note: result.note,
    enabled: result.enabled,
  }
}

export function McpSkillsSection(props: McpSkillsSectionProps): React.ReactNode {
  const { host } = props
  const locale = props.getLocale?.() ?? 'zh'
  const t = props.t ?? translateFactory(locale)

  const [servers, setServers] = React.useState<McpServerView[]>([])
  const [skills, setSkills] = React.useState<SkillDirectoryEntry[]>([])
  const [loading, setLoading] = React.useState({ mcp: true, skills: true })
  const [view, setView] = React.useState<'market' | 'mcp' | 'skills'>('market')

  // 支持外部深链（如 openPage('mcp-skills', { tab: 'skills' })）直接切到指定标签。
  React.useEffect(() => {
    const target = props.requestedTab
    if (target === 'skill' || target === 'skills' || target === 'mcp' || target === 'market') {
      setView(target === 'skill' ? 'skills' : target)
      setNotice('')
      setError('')
    }
  }, [props.requestedTab, props.requestedTabSeq])

  // P3-7：命令面板直达 MCP / 技能页签。
  React.useEffect(() => {
    const onPageTab = (event: Event): void => {
      const detail = (event as CustomEvent<{ page?: string; tab?: string }>).detail
      if (detail?.page !== 'mcp-skills' || typeof detail.tab !== 'string') return
      if (detail.tab === 'market' || detail.tab === 'mcp' || detail.tab === 'skills') setView(detail.tab)
    }
    window.addEventListener('wexora:page-tab', onPageTab)
    return () => window.removeEventListener('wexora:page-tab', onPageTab)
  }, [])
  const [mcpStatusFilter, setMcpStatusFilter] = React.useState<'all' | 'ready' | 'error' | 'disabled' | 'unknown'>('all')
  const [mcpSort, setMcpSort] = React.useState<'default' | 'name' | 'tools'>('default')
  const [skillSourceFilter, setSkillSourceFilter] = React.useState<'all' | 'directory' | 'file'>('all')
  const [skillSort, setSkillSort] = React.useState<'default' | 'name'>('default')

  // ---- AI 智能搜索 ----
  const [aiQuery, setAiQuery] = React.useState('')
  const [aiScope, setAiScope] = React.useState<McpSkillsSearchScope>('all')
  const [aiLoading, setAiLoading] = React.useState(false)
  const [aiResult, setAiResult] = React.useState<McpSkillsSearchResult | null>(null)
  const [aiError, setAiError] = React.useState('')
  const [aiOpen, setAiOpen] = React.useState(false)
  const [recentQueries, setRecentQueries] = React.useState<string[]>(() => readAiRecent())
  /** 从 AI 结果跳市场时传给 MarketPanel 的初始查询。 */
  const [marketSeed, setMarketSeed] = React.useState('')
  const [marketSeedKind, setMarketSeedKind] = React.useState<'mcp' | 'skill'>('mcp')
  const aiInputRef = React.useRef<HTMLInputElement>(null)
  const aiSeq = React.useRef(0)

  const examples = React.useMemo(
    () => [t('aiExample1'), t('aiExample2'), t('aiExample3'), t('aiExample4'), t('aiExample5')],
    [t],
  )

  const pushRecent = React.useCallback((query: string): void => {
    setRecentQueries((current) => {
      const next = [query, ...current.filter((item) => item !== query)].slice(0, 6)
      writeAiRecent(next)
      return next
    })
  }, [])

  const executeAiSearch = React.useCallback(async (
    queryOverride?: string,
    scopeOverride?: McpSkillsSearchScope,
  ): Promise<void> => {
    if (host === undefined) return
    const query = (queryOverride ?? aiQuery).trim()
    if (query.length === 0) {
      aiInputRef.current?.focus()
      return
    }
    const scope = scopeOverride ?? aiScope
    setAiQuery(query)
    setAiOpen(true)
    setAiLoading(true)
    setAiError('')
    const sequence = ++aiSeq.current
    try {
      const result = await host.searchMcpSkills({
        query,
        scope,
        locale: locale.startsWith('zh') ? 'zh' : 'en',
        limit: 24,
      })
      if (sequence !== aiSeq.current) return
      setAiResult(result)
      pushRecent(query)
    } catch (cause) {
      if (sequence !== aiSeq.current) return
      setAiError(messageOf(cause))
    } finally {
      if (sequence === aiSeq.current) setAiLoading(false)
    }
  }, [aiQuery, aiScope, host, locale, pushRecent])

  const changeAiScope = React.useCallback((next: McpSkillsSearchScope): void => {
    setAiScope(next)
    const query = aiQuery.trim()
    if (aiOpen && query.length > 0) void executeAiSearch(query, next)
  }, [aiOpen, aiQuery, executeAiSearch])

  /** 关闭 / 清空搜索：让在途请求作废，避免它回填已关闭的面板。 */
  const cancelAiSearch = React.useCallback((): void => {
    aiSeq.current += 1
    setAiLoading(false)
    setAiError('')
  }, [])

  // `/` 聚焦搜索：输入框 / 文本域 / contentEditable 内不抢键盘。
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target !== null && (
        target.tagName === 'INPUT'
        || target.tagName === 'TEXTAREA'
        || target.tagName === 'SELECT'
        || target.isContentEditable
      )) return
      event.preventDefault()
      aiInputRef.current?.focus()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  const [notice, setNotice] = React.useState('')
  const [error, setError] = React.useState('')
  const [busyIds, setBusyIds] = React.useState<Record<string, 'test' | 'refresh'>>({})
  const [form, setForm] = React.useState<
    null | { mode: 'create'; preset?: McpServerView } | { mode: 'edit'; server: McpServerView }
  >(null)
  const [jsonOpen, setJsonOpen] = React.useState(false)
  const [detailId, setDetailId] = React.useState<string | null>(null)
  /** 刷新 / 测试后强制重拉资源与提示词。 */
  const [detailNonce, setDetailNonce] = React.useState(0)
  const [detail, setDetail] = React.useState<McpDetailData>({ loading: false })
  const [skillDetail, setSkillDetail] = React.useState<null | {
    name: string
    description: string
    path: string
    file?: string
    content?: string
    loading?: boolean
    error?: string
  }>(null)
  const [confirm, setConfirm] = React.useState<
    null | { kind: 'mcp'; server: McpServerView } | { kind: 'skill'; skill: SkillDirectoryEntry }
  >(null)
  const [deleting, setDeleting] = React.useState(false)
  const noticeTimer = React.useRef<number | undefined>(undefined)

  const flash = React.useCallback((message: string): void => {
    setNotice(message)
    setError('')
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(''), 4200)
  }, [])

  const loadServers = React.useCallback(async (): Promise<void> => {
    if (host === undefined) return
    try {
      setServers(await host.listMcp())
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading((current) => ({ ...current, mcp: false }))
    }
  }, [host])

  const loadSkills = React.useCallback(async (): Promise<void> => {
    if (host === undefined) return
    try {
      setSkills(await host.listSkills())
    } catch (cause) {
      setError(messageOf(cause))
    } finally {
      setLoading((current) => ({ ...current, skills: false }))
    }
  }, [host])

  React.useEffect(() => {
    void loadServers()
  }, [loadServers])
  React.useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  // 详情弹层：工具来自列表记录，资源 / 提示词按需拉取。
  React.useEffect(() => {
    if (detailId === null || host === undefined) return undefined
    let cancelled = false
    setDetail({ loading: true })
    Promise.all([host.listMcpResources(detailId), host.listMcpPrompts(detailId)])
      .then(([resources, prompts]) => {
        if (!cancelled) {
          setDetail({ loading: false, resources: resources.resources, prompts: prompts.prompts })
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setDetail({ loading: false, error: messageOf(cause) })
      })
    return () => {
      cancelled = true
    }
  }, [detailId, host, detailNonce])

  React.useEffect(() => () => {
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current)
  }, [])

  // AI 智能搜索结果与市场页共用同一套连接 / 配置 / 详情 / 安装动作。
  // 必须在任何早退分支之前调用，遵守 React Hook 顺序规则。
  const marketActions = useMarketActions({
    t,
    host,
    onChanged: () => { void Promise.all([loadServers(), loadSkills()]) },
    onOpenMcpConfig: (entry) => setForm({ mode: 'create', preset: marketEntryToServer(entry) }),
  })

  if (host === undefined) {
    return (
      <div className="wx-mcp-page">
        <style>{CSS}</style>
        <Banner kind="error">{t('unavailable')}</Banner>
      </div>
    )
  }

  const reload = async (): Promise<void> => {
    await Promise.all([loadServers(), loadSkills()])
  }

  const withBusy = async (
    id: string,
    kind: 'test' | 'refresh',
    action: () => Promise<void>,
  ): Promise<void> => {
    setBusyIds((current) => ({ ...current, [id]: kind }))
    try {
      await action()
    } finally {
      setBusyIds((current) => {
        const next = { ...current }
        delete next[id]
        return next
      })
    }
  }

  const testServer = async (server: McpServerView): Promise<void> => {
    await withBusy(server.id, 'test', async () => {
      try {
        const result = await host.testMcp(server.id)
        if (result.ok) flash(t('testOk'))
        else setError(formatText(t('testFailed'), { message: result.error ?? t('statusError') }))
      } catch (cause) {
        setError(messageOf(cause))
      }
      await loadServers()
    })
  }

  const refreshServer = async (server: McpServerView): Promise<void> => {
    await withBusy(server.id, 'refresh', async () => {
      try {
        const result = await host.refreshMcp(server.id)
        flash(formatText(t('refreshOk'), { count: String(result.count) }))
      } catch (cause) {
        setError(formatText(t('refreshFailed'), { message: messageOf(cause) }))
      }
      await loadServers()
      if (detailId === server.id) setDetailNonce((value) => value + 1)
    })
  }

  const toggleEnabled = async (server: McpServerView, next: boolean): Promise<void> => {
    try {
      await host.updateMcp(server.id, { enabled: next })
      await loadServers()
      flash(t('applied'))
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const submitForm = async (result: McpFormResult): Promise<void> => {
    const editing = form !== null && form.mode === 'edit' ? form.server : undefined
    if (servers.some((row) => row.name.toLowerCase() === result.name.toLowerCase() && row.id !== editing?.id)) {
      throw new Error(t('duplicate'))
    }
    if (editing !== undefined) {
      await host.updateMcp(editing.id, toUpdatePatch(result))
    } else {
      await host.createMcp(toCreateInput(result))
    }
    await reload()
    flash(t('applied'))
  }

  const importJson = async (text: string): Promise<void> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error(t('invalidJson'))
    }
    const root = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
    const candidate = root === undefined ? undefined : (root.mcpServers ?? root.servers ?? root)
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      throw new Error(t('invalidJson'))
    }
    const entries = Object.entries(candidate as Record<string, unknown>)
    const existing = new Set(servers.map((row) => row.name.toLowerCase()))
    const created: string[] = []
    let skipped = 0
    // 逐条建：JSON 导入没有批量 RPC，失败的那条跳过并计数（不整批回滚）。
    for (const [rawName, rawConfig] of entries) {
      const name = String(rawName).trim()
      if (!/^[A-Za-z0-9_.-]{1,48}$/u.test(name) || existing.has(name.toLowerCase())) {
        skipped += 1
        continue
      }
      const config = (typeof rawConfig === 'object' && rawConfig !== null ? rawConfig : {}) as Record<string, unknown>
      const command = typeof config.command === 'string' ? config.command.trim() : ''
      const url = typeof config.url === 'string' ? config.url.trim() : ''
      const declaredType = typeof config.type === 'string' ? config.type.toLowerCase() : ''
      const preferHttp = declaredType === 'http' || declaredType === 'streamable-http' || declaredType === 'sse'
      const input: McpCreateInput = { name }
      if (config.disabled === true) input.enabled = false
      const rawAllowed = config.allowedTools ?? config.allowed_tools
      if (Array.isArray(rawAllowed)) {
        const allowed = rawAllowed.map(String).map((item) => item.trim()).filter(Boolean)
        if (allowed.length > 0) input.allowedTools = allowed
      }
      const env = asStringMap(config.env)
      const headers = asStringMap(config.headers)
      if (preferHttp && url.length > 0) {
        input.transport = 'http'
        input.url = url
        if (Object.keys(headers).length > 0) input.headers = headers
      } else if (command.length > 0) {
        input.transport = 'stdio'
        input.command = command
        if (Array.isArray(config.args)) input.args = config.args.map(String)
        if (Object.keys(env).length > 0) input.env = env
      } else if (url.length > 0) {
        input.transport = 'http'
        input.url = url
        if (Object.keys(headers).length > 0) input.headers = headers
      } else {
        skipped += 1
        continue
      }
      try {
        await host.createMcp(input)
        created.push(name)
        existing.add(name.toLowerCase())
      } catch {
        skipped += 1
      }
    }
    await reload()
    if (created.length === 0) {
      throw new Error(entries.length > 0 ? t('importNone') : t('invalidJson'))
    }
    flash(
      skipped > 0
        ? formatText(t('importedSkipped'), { count: String(created.length), skipped: String(skipped) })
        : formatText(t('imported'), { count: String(created.length) }),
    )
  }

  const openSkill = async (skill: SkillDirectoryEntry): Promise<void> => {
    const base = { name: skill.name, description: skill.description, path: skill.path }
    setSkillDetail({ ...base, loading: true })
    try {
      const result = await host.readSkill(skill.path)
      setSkillDetail({ ...base, file: result.path, content: result.content })
    } catch (cause) {
      setSkillDetail({ ...base, error: messageOf(cause) })
    }
  }

  const importSkills = async (mode: 'directory' | 'zip'): Promise<void> => {
    try {
      const result = await host.importSkills(mode)
      if (result === null) {
        setError(t('directoryUnavailable'))
        return
      }
      if (result.imported.length > 0) {
        flash(
          formatText(t('skillImported'), { names: result.imported.join(', ') })
          + (result.skipped.length > 0 ? `  ${formatText(t('skillSkipped'), { count: String(result.skipped.length) })}` : ''),
        )
      } else if (result.skipped.length > 0) {
        setError(formatText(t('skillSkipped'), { count: String(result.skipped.length) }))
      }
      await loadSkills()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const openSkillsDirectory = async (): Promise<void> => {
    try {
      await host.openSkillsDirectory()
    } catch (cause) {
      setError(messageOf(cause))
    }
  }

  const confirmRemove = async (): Promise<void> => {
    const target = confirm
    if (target === null) return
    setDeleting(true)
    try {
      if (target.kind === 'mcp') {
        await host.removeMcp(target.server.id)
        if (detailId === target.server.id) setDetailId(null)
      } else {
        await host.deleteSkill(target.skill.path)
        if (skillDetail?.path === target.skill.path) setSkillDetail(null)
      }
      setConfirm(null)
      await reload()
      flash(t('applied'))
    } catch (cause) {
      setConfirm(null)
      setError(messageOf(cause))
    } finally {
      setDeleting(false)
    }
  }

  const visibleServers = servers
    .filter((row) => {
      if (mcpStatusFilter === 'all') return true
      if (mcpStatusFilter === 'disabled') return !row.enabled
      if (!row.enabled) return false
      if (mcpStatusFilter === 'ready') return row.status === 'ready'
      if (mcpStatusFilter === 'error') return row.status === 'error'
      return row.status !== 'ready' && row.status !== 'error'
    })
    .slice()
    .sort((left, right) => {
      if (mcpSort === 'name') return left.name.localeCompare(right.name)
      if (mcpSort === 'tools') return right.tool_count - left.tool_count || left.name.localeCompare(right.name)
      return 0
    })

  const visibleSkills = skills
    .filter((row) => skillSourceFilter === 'all' || row.source === skillSourceFilter)
    .slice()
    .sort((left, right) => skillSort === 'name' ? left.name.localeCompare(right.name) : 0)

  /** AI 命中全部来自市场：直接渲染市场卡片，支持连接 / 配置 / 详情 / 安装。 */
  const aiCards: React.ReactNode[] = []
  for (const hit of aiResult?.results ?? []) {
    if (hit.kind === 'mcp' && hit.marketEntry !== undefined) {
      const entry = hit.marketEntry as MarketMcpEntry
      aiCards.push(
        <div className="wx-ai-market-card" key={`ai-mcp:${hit.id}`}>
          <McpMarketCard
            t={t}
            entry={entry}
            busy={marketActions.busy}
            onDetail={() => marketActions.openMcpDetail(entry)}
            onConfigure={() => marketActions.openMcpConfig(entry)}
            onConnect={() => marketActions.handleConnectCard(entry)}
          />
          <div className="wx-ai-market-meta">
            <MatchScore score={hit.score} label={t('aiMatch', { value: String(Math.round(hit.score * 100)) })} />
            <ReasonChips reasons={hit.reasons} />
          </div>
        </div>,
      )
      continue
    }
    if (hit.kind === 'skill' && hit.marketEntry !== undefined) {
      const entry = hit.marketEntry as MarketSkillEntry
      aiCards.push(
        <div className="wx-ai-market-card" key={`ai-skill:${hit.id}`}>
          <SkillMarketCard
            t={t}
            entry={entry}
            busy={marketActions.busy}
            onDetail={() => marketActions.openSkillDetail(entry)}
            onInstall={() => marketActions.handleInstallCard(entry)}
          />
          <div className="wx-ai-market-meta">
            <MatchScore score={hit.score} label={t('aiMatch', { value: String(Math.round(hit.score * 100)) })} />
            <ReasonChips reasons={hit.reasons} />
          </div>
        </div>,
      )
    }
  }

  const detailServer = detailId === null ? null : servers.find((row) => row.id === detailId) ?? null

  return (
    <div className="wx-mcp-page">
      <style>{CSS}</style>

      <header className="wx-mcp-head">
        <span className="wx-mcp-head-mark" aria-hidden="true"><PageMarkIcon /></span>
        <div className="wx-mcp-head-text">
          <h1 className="wx-mcp-title">{t('title')}</h1>
          <p className="wx-mcp-intro">{t('intro')}</p>
        </div>
        <div className="wx-mcp-head-actions">
          <Button onClick={() => void reload()} disabled={loading.mcp || loading.skills}>{t('refresh')}</Button>
          <Button onClick={() => setJsonOpen(true)}>{t('jsonTab')}</Button>
          <Button primary onClick={() => setForm({ mode: 'create' })}>{t('add')}</Button>
        </div>
      </header>

      <div className="wx-mcp-toolbar">
        <AiSearchBar
          t={t}
          value={aiQuery}
          scope={aiScope}
          loading={aiLoading}
          recent={recentQueries}
          examples={examples}
          inputRef={aiInputRef}
          showSuggestions={!aiOpen}
          onChange={(next) => {
            setAiQuery(next)
            if (next.trim().length === 0) {
              setAiOpen(false)
              setAiResult(null)
              cancelAiSearch()
            }
          }}
          onSubmit={() => void executeAiSearch()}
          onScopeChange={changeAiScope}
          onExample={(query) => {
            setAiQuery(query)
            void executeAiSearch(query, aiScope)
          }}
          onClearRecent={() => {
            setRecentQueries([])
            writeAiRecent([])
          }}
        />
      </div>

      <div className="wx-mcp-tabs-row">
        <div className="wx-mcp-tabs" role="tablist" aria-label={t('title')}>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'market' && !aiOpen}
            className="wx-mcp-tab"
            data-active={view === 'market' && !aiOpen}
            onClick={() => {
              setView('market')
              setAiOpen(false)
              setAiQuery('')
              setAiResult(null)
              cancelAiSearch()
              setMarketSeed('')
              setMarketSeedKind('mcp')
              setNotice('')
              setError('')
            }}
          >
            {t('marketTitle')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'mcp' && !aiOpen}
            className="wx-mcp-tab"
            data-active={view === 'mcp' && !aiOpen}
            onClick={() => {
              setView('mcp')
              setAiOpen(false)
              setAiQuery('')
              setAiResult(null)
              cancelAiSearch()
              setNotice('')
              setError('')
            }}
          >
            {t('mcpTitle')}
            <span className="wx-mcp-count">{servers.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'skills' && !aiOpen}
            className="wx-mcp-tab"
            data-active={view === 'skills' && !aiOpen}
            onClick={() => {
              setView('skills')
              setAiOpen(false)
              setAiQuery('')
              setAiResult(null)
              cancelAiSearch()
              setNotice('')
              setError('')
            }}
          >
            {t('skillTitle')}
            <span className="wx-mcp-count">{skills.length}</span>
          </button>
        </div>

        {view !== 'market' && !aiOpen && view === 'mcp' && (
          <div className="wx-mcp-filterbar">
            <span className="wx-mcp-filter-label">{t('filterStatus')}</span>
            <div className="wx-mcp-filter-group" role="group" aria-label={t('filterStatus')}>
              {([
                ['all', t('filterAll')],
                ['ready', t('filterReady')],
                ['error', t('filterError')],
                ['disabled', t('filterDisabled')],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="wx-mcp-filter"
                  data-active={mcpStatusFilter === key}
                  aria-pressed={mcpStatusFilter === key}
                  onClick={() => setMcpStatusFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="wx-mcp-filter-spacer" />
            <label className="wx-mcp-sort">
              {t('sortBy')}
              <select value={mcpSort} onChange={(event) => setMcpSort(event.target.value as typeof mcpSort)}>
                <option value="default">{t('sortDefault')}</option>
                <option value="name">{t('sortName')}</option>
                <option value="tools">{t('sortTools')}</option>
              </select>
            </label>
          </div>
        )}

        {view !== 'market' && !aiOpen && view === 'skills' && (
          <div className="wx-mcp-filterbar">
            <span className="wx-mcp-filter-label">{t('filterSource')}</span>
            <div className="wx-mcp-filter-group" role="group" aria-label={t('filterSource')}>
              {([
                ['all', t('filterAll')],
                ['directory', t('sourceDirectory')],
                ['file', t('sourceFile')],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="wx-mcp-filter"
                  data-active={skillSourceFilter === key}
                  aria-pressed={skillSourceFilter === key}
                  onClick={() => setSkillSourceFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="wx-mcp-filter-spacer" />
            <label className="wx-mcp-sort">
              {t('sortBy')}
              <select value={skillSort} onChange={(event) => setSkillSort(event.target.value as typeof skillSort)}>
                <option value="default">{t('sortDefault')}</option>
                <option value="name">{t('sortName')}</option>
              </select>
            </label>
            <span className="wx-mcp-toolbar-end">
              <Button disabled={loading.skills} onClick={() => void importSkills('directory')}>
                {t('importSkills')}
              </Button>
              <span className="wx-mcp-optional">
                <Button disabled={loading.skills} onClick={() => void importSkills('zip')}>
                  {t('importZip')}
                </Button>
              </span>
              <span className="wx-mcp-optional">
                <Button onClick={() => void openSkillsDirectory()}>{t('openSkills')}</Button>
              </span>
            </span>
          </div>
        )}
      </div>

      {notice.length > 0 && <Banner kind="ok">{notice}</Banner>}
      {error.length > 0 && <Banner kind="error">{error}</Banner>}

      {aiOpen ? (
        <div className="wx-mcp-body">
          {marketActions.notice.length > 0 && <Banner kind="ok">{marketActions.notice}</Banner>}
          <AiSearchPanel
            t={t}
            query={aiQuery}
            result={aiResult}
            loading={aiLoading}
            error={aiError}
            onRetry={() => void executeAiSearch(aiQuery, aiScope)}
            onClose={() => {
              setAiOpen(false)
              cancelAiSearch()
            }}
            onRelated={(query) => {
              setAiQuery(query)
              void executeAiSearch(query, aiScope)
            }}
            onOpenMarket={(query, scope) => {
              setMarketSeed(query)
              setMarketSeedKind(scope === 'skill' ? 'skill' : 'mcp')
              setAiOpen(false)
              setView('market')
            }}
          >
            {aiCards.length > 0 && (
              <>
                <style>{MARKET_CARD_CSS}</style>
                <div className="wx-mcp-rows">{aiCards}</div>
              </>
            )}
          </AiSearchPanel>
          {marketActions.elements}
        </div>
      ) : view === 'market' ? (
        <div className="wx-mcp-body">
          <MarketPanel
            t={t}
            host={host}
            initialQuery={marketSeed}
            initialKind={marketSeedKind}
            onOpenMcpConfig={(entry: MarketMcpEntry) => {
              setForm({
                mode: 'create',
                preset: marketEntryToServer(entry),
              })
            }}
            onChanged={() => void reload()}
          />
        </div>
      ) : (
        <div className="wx-mcp-body">
          <div className="wx-mcp-scroll">
            {view === 'mcp' ? (
              loading.mcp && servers.length === 0 ? (
                <div className="wx-mcp-skeletons">
                  <div className="wx-mcp-skeleton" />
                  <div className="wx-mcp-skeleton" />
                  <div className="wx-mcp-skeleton" />
                  <div className="wx-mcp-skeleton" />
                </div>
              ) : visibleServers.length === 0 ? (
                servers.length === 0 ? (
                  <EmptyState
                    icon={<PlugIcon />}
                    title={t('mcpEmpty')}
                    hint={t('mcpHint')}
                    actions={<Button primary onClick={() => setForm({ mode: 'create' })}>{t('add')}</Button>}
                  />
                ) : (
                  <EmptyState icon={<PlugIcon size={18} />} title={t('noMatchMcp')} hint="" />
                )
              ) : (
                <div className="wx-mcp-rows">
                  {visibleServers.map((server) => (
                    <ServerCard
                      key={server.id}
                      t={t}
                      server={server}
                      busy={busyIds[server.id]}
                      onOpen={() => setDetailId(server.id)}
                      onTest={() => void testServer(server)}
                      onRefresh={() => void refreshServer(server)}
                      onEdit={() => setForm({ mode: 'edit', server })}
                      onRemove={() => setConfirm({ kind: 'mcp', server })}
                    />
                  ))}
                </div>
              )
            ) : loading.skills && skills.length === 0 ? (
              <div className="wx-mcp-skeletons">
                <div className="wx-mcp-skeleton" />
                <div className="wx-mcp-skeleton" />
                <div className="wx-mcp-skeleton" />
                <div className="wx-mcp-skeleton" />
              </div>
            ) : visibleSkills.length === 0 ? (
              skills.length === 0 ? (
                <EmptyState
                  icon={<SkillIcon />}
                  title={t('skillEmpty')}
                  hint={t('skillsHint')}
                  actions={
                    <>
                      <Button primary onClick={() => void importSkills('directory')}>{t('importSkills')}</Button>
                      <Button onClick={() => void importSkills('zip')}>{t('importZip')}</Button>
                    </>
                  }
                />
              ) : (
                <EmptyState icon={<SkillIcon size={18} />} title={t('noMatchSkills')} hint="" />
              )
            ) : (
              <div className="wx-mcp-rows">
                {visibleSkills.map((skill) => (
                  <SkillCard
                    key={skill.path}
                    t={t}
                    skill={skill}
                    onOpen={() => void openSkill(skill)}
                    onRemove={() => setConfirm({ kind: 'skill', skill })}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {detailServer !== null && (
        <McpDetailModal
          t={t}
          server={detailServer}
          detail={detail}
          action={busyIds[detailServer.id]}
          onTest={() => void testServer(detailServer)}
          onRefresh={() => void refreshServer(detailServer)}
          onEdit={() => setForm({ mode: 'edit', server: detailServer })}
          onToggleEnabled={(next) => void toggleEnabled(detailServer, next)}
          onClose={() => setDetailId(null)}
        />
      )}

      {skillDetail !== null && (
        <Modal
          open
          title={skillDetail.name}
          closeLabel={t('close')}
          onClose={() => setSkillDetail(null)}
          footer={
            <>
              <Button onClick={() => void openSkillsDirectory()}>{t('openSkills')}</Button>
              <Button primary onClick={() => setSkillDetail(null)}>{t('close')}</Button>
            </>
          }
        >
          <p className="wx-mcp-path">{skillDetail.file ?? skillDetail.path}</p>
          {skillDetail.description.length > 0 && <p className="wx-mcp-hint">{skillDetail.description}</p>}
          {skillDetail.loading === true && <p className="wx-mcp-hint">{t('loading')}</p>}
          {skillDetail.error !== undefined && skillDetail.error.length > 0 && (
            <Banner kind="error">{skillDetail.error}</Banner>
          )}
          {skillDetail.content !== undefined && (
            <pre className="wx-mcp-skill-content">{skillDetail.content}</pre>
          )}
        </Modal>
      )}

      {confirm !== null && (
        <Modal
          open
          title={t('deleteTitle')}
          closeLabel={t('cancel')}
          onClose={() => setConfirm(null)}
          footer={
            <>
              <Button onClick={() => setConfirm(null)} disabled={deleting}>{t('cancel')}</Button>
              <button
                type="button"
                className="wx-button wx-mcp-danger"
                disabled={deleting}
                onClick={() => void confirmRemove()}
              >
                {deleting ? t('deleting') : t('confirmDelete')}
              </button>
            </>
          }
        >
          <p style={hintStyle}>
            {confirm.kind === 'mcp'
              ? formatText(t('deleteMcpConfirm'), { name: confirm.server.name })
              : formatText(t('deleteSkillConfirm'), { name: confirm.skill.name })}
          </p>
        </Modal>
      )}

      {form !== null && (
        <McpFormModal
          t={t}
          mode={form.mode}
          server={form.mode === 'edit' ? form.server : form.preset}
          onClose={() => setForm(null)}
          onSubmit={submitForm}
        />
      )}

      {jsonOpen && (
        <JsonImportModal
          t={t}
          onClose={() => setJsonOpen(false)}
          onSubmit={importJson}
        />
      )}
    </div>
  )
}
