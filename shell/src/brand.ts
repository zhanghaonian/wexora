/**
 * Wexora 品牌注入。
 *
 * 客户端框架的 web 前端（`dsh-web-frontend`）在浏览器里渲染，品牌走 `slots` 服务：
 *   - `sidebar.brand.mark` / `sidebar.brand.name`
 *   - `conversation.hero.brand.mark`
 * 这些 slot 由 `@deepseek-ai/dsh-client-ui-brand-official` 的**客户端**插件填充，
 * 而客户端插件必须是框架能按包名解析的 `dsh.client` 包（见
 * `dsh-client-modules` 的 `require.resolve(`${name}/package.json`)`）。本壳只能改
 * `shell/`，无法在框架的 profile/node_modules 里安装本地包，所以这里走兜底路线：
 * 页面 `dom-ready` 后注入一段幂等脚本，把 slot 的 DOM 换成 Wexora 的 logo 与文案，
 * 并用 MutationObserver 覆盖框架的异步重渲染。
 *
 * 同时注入 Windows 标题带：`titleBarStyle: 'hidden'` + `titleBarOverlay` 只保留
 * 系统按钮，顶部那条（overlay 高度）需要页面自己留白并可拖拽，做法与桌面版的
 * `.frame:before` 一致。
 *
 * 另外去掉对话域左上角多余的兜底品牌块：`ChatDomain.tsx` 会在框架侧栏之外
 * 额外渲染一个 `<BrandMark/>`（18px logo + 「Wexora」），与框架侧栏自己的品牌行
 * 重复。该块由 React 管理、且 `ChatDomain.tsx` 不归本壳改，故在这里按 DOM
 * 特征（未打标的 Wexora logo img + 绝对定位外层）隐藏其外层，只留框架那一行。
 */

/** 与 `src/brand/index.ts` 的 BRAND_NAME 保持一致。 */
export const BRAND_NAME = 'Wexora'

/** 欢迎页 Hero 标题 / 启动页副标题。 */
export const BRAND_TAGLINE = '抵达未至之境'

/** 顶部标题带高度，与 main.ts 的 `titleBarOverlay.height` 一致。 */
export const TITLE_BAR_HEIGHT = 40

/** 顶部标题带底色（对齐框架侧栏的浅灰填充）。 */
export const TITLE_BAR_COLOR = '#f5f6f7'

/**
 * 品牌注入样式表。
 *
 * 只允许用 `!important` 覆盖框架的样式：注入脚本写在 `document.head` 末尾，
 * 但框架的 CSS Module 规则在 `style[data-plugin-css]` 里，靠后不一定压得住，
 * 所以这里显式提升优先级。选择器用 CSS module 哈希里稳定保留的语义片段
 * （`turnErrorRow` / `iconButton` …），不依赖完整类名。
 */
const BRAND_STYLE_ID = 'wexora-brand-style'

const BRAND_CSS = `
/* 框架的 turn-error 行：三列 grid 在长文下会挤成一团（正文 span 不换行、
   错误码被顶到行尾）。改为两行——第一行 红点 + 标题 + 正文（可换行），
   第二行 错误码（等宽、右对齐、可换行）。 */
[class*="turnErrorRow"] {
  grid-template-columns: 10px minmax(0, 1fr) !important;
  align-items: start !important;
  column-gap: 8px !important;
  row-gap: 2px !important;
}
[class*="turnErrorRow"] > [class*="turnErrorCopy"] {
  min-width: 0 !important;
  overflow-wrap: anywhere !important;
}
[class*="turnErrorRow"] > [class*="turnErrorCopy"] > [class*="turnErrorMessage"] {
  min-width: 0 !important;
  white-space: normal !important;
  overflow-wrap: anywhere !important;
}
[class*="turnErrorRow"] > [class*="turnErrorCode"] {
  grid-column: 2 !important;
  justify-self: end !important;
  min-width: 0 !important;
  max-width: 100% !important;
  white-space: normal !important;
  overflow-wrap: anywhere !important;
  text-align: right !important;
}
/* 对话域左上角的兜底品牌 seam（ChatDomain 的 <BrandMark/>）：与框架侧栏的
   品牌行重复，隐藏其绝对定位外层，只保留框架自己那一行。 */
[data-wexora-seam] {
  display: none !important;
}
`.replace(/HEIGHT/g, String(TITLE_BAR_HEIGHT))

export interface BrandScriptOptions {
  /** logo 地址（主进程生成的 data URL，或本地静态服务的 `/brand/logo.png`）。 */
  logoUrl: string
}

/**
 * 生成注入页面的脚本。
 *
 * 脚本幂等：重复执行不会叠加；框架重渲染后 MutationObserver 会重新套用。
 * 选择器用 CSS module 哈希里稳定保留的部分（`brandMark` / `brandName` /
 * `fishHitbox` / `headlineText`），不依赖框架的构建哈希。
 */
export function buildBrandScript(options: BrandScriptOptions): string {
  const logo = JSON.stringify(options.logoUrl)
  const name = JSON.stringify(BRAND_NAME)
  const tagline = JSON.stringify(BRAND_TAGLINE)
  const css = JSON.stringify(BRAND_CSS)
  return `(() => {
  'use strict'
  const LOGO = ${logo}
  const NAME = ${name}
  const TAGLINE = ${tagline}
  const CSS = ${css}

  function ensureStyle() {
    if (document.getElementById('${BRAND_STYLE_ID}')) return
    const style = document.createElement('style')
    style.id = '${BRAND_STYLE_ID}'
    style.textContent = CSS
    ;(document.head || document.documentElement).appendChild(style)
  }

  // 幂等靠「当前内容是否已是目标内容」判断，而不是打标记：框架的 React 在
  // 折叠/最大化等重渲染后可能把 slot 的 SVG 换回来，标记会让我们漏掉这次还原。
  function setMark(el, size) {
    if (el === null) return
    const existing = el.querySelector('img[data-wexora-logo]')
    if (existing !== null && existing.getAttribute('src') === LOGO) return
    el.innerHTML = ''
    const img = document.createElement('img')
    img.setAttribute('data-wexora-logo', '')
    img.src = LOGO
    img.alt = NAME
    img.width = size
    img.height = size
    img.setAttribute('aria-hidden', 'true')
    img.style.cssText = 'width:' + size + 'px;height:' + size + 'px;object-fit:contain;' +
      'display:block;pointer-events:none;'
    el.appendChild(img)
  }

  function setName(el) {
    if (el === null) return
    if (el.textContent === NAME && el.querySelector('svg') === null) return
    el.textContent = NAME
    el.style.cssText = 'font-size:18px;font-weight:600;letter-spacing:0.04em;line-height:24px;'
  }

  // 去掉对话域左上角多余的兜底品牌块。框架的 logo 已被 setMark 打上
  // data-wexora-logo，所以这里只认「未打标的 Wexora logo img」——即
  // ChatDomain 的 <BrandMark/>（默认 18px）。隐藏其绝对定位外层；用属性
  // 标记而非移除节点，避免 React 后续重渲染时操作已分离的 DOM。
  function stripSeam() {
    const imgs = document.querySelectorAll('img[alt="' + NAME + '"]:not([data-wexora-logo])')
    for (const img of imgs) {
      let el = img.parentElement
      while (el !== null && el !== document.body) {
        if (el.style.position === 'absolute' && el.style.pointerEvents === 'none') {
          el.setAttribute('data-wexora-seam', '')
          break
        }
        el = el.parentElement
      }
    }
  }

  function patch() {
    ensureStyle()
    // 不要抢 document.title：框架会把它维护成当前会话标题。
    const icon = document.querySelector('link[rel~="icon"]')
    if (icon !== null) {
      icon.setAttribute('href', LOGO)
      icon.setAttribute('type', 'image/png')
    }
    const marks = document.querySelectorAll('[class*="brandMark"],[class*="railMark"]')
    for (const el of marks) setMark(el, 24)
    const heroMarks = document.querySelectorAll('[class*="fishHitbox"]')
    for (const el of heroMarks) setMark(el, 34)
    const names = document.querySelectorAll('[class*="brandName"]')
    for (const el of names) setName(el)
    const headlines = document.querySelectorAll('[class*="headlineText"]')
    for (const el of headlines) {
      if (el.textContent === TAGLINE) continue
      el.textContent = TAGLINE
    }
    stripSeam()
  }

  patch()
  let queued = false
  const observer = new MutationObserver(() => {
    if (queued) return
    queued = true
    requestAnimationFrame(() => {
      queued = false
      patch()
    })
  })
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
  return JSON.stringify({
    title: document.title,
    style: document.getElementById('${BRAND_STYLE_ID}') !== null,
    marks: document.querySelectorAll('[class*="brandMark"],[class*="railMark"]').length,
    heroMarks: document.querySelectorAll('[class*="fishHitbox"]').length,
    names: document.querySelectorAll('[class*="brandName"]').length,
    headlines: document.querySelectorAll('[class*="headlineText"]').length,
    imgs: Array.from(
      document.querySelectorAll('[class*="brandMark"] img, [class*="fishHitbox"] img'),
    ).map((img) => ({
      src: img.src.slice(0, 32),
      complete: img.complete,
      naturalWidth: img.naturalWidth,
      rect: img.getBoundingClientRect().toJSON(),
    })),
  })
})()`
}
