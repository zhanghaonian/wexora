/**
 * Wexora 品牌常量。
 *
 * 单一来源：产品名、logo 地址、版本号都在这里，UI 里不要写死。
 * 版本号以 package.json 为准（打包脚本也读它命名产物）。
 */

/** 应用名（界面 / 窗口标题 / 启动页主标题 / 智能体名）。 */
export const BRAND_NAME = 'Wexora'

/** 英文 / 产品名（安装包、进程名、DI 仍用 Wexora）。 */
export const BRAND_NAME_EN = 'Wexora'

/** 中文产品名（界面文案用，如引导副题、头部产品名）。 */
export const BRAND_NAME_CN = '问境'

/** 品牌 slogan（启动页 / 空状态副标题）。 */
export const BRAND_TAGLINE = '抵达未至之境'

/**
 * logo 地址。前端构建后落在 `web/logo.png`（vite base 是 `/static/`），
 * 因此运行时用 `/static/logo.png`；源图是 `src/assets/logo.png`。
 */
export const BRAND_LOGO = '/static/logo.png'

/** 源图路径（脚本 / 构建用，例如 scripts/make-icon.mjs 读的就是它）。 */
export const BRAND_LOGO_SOURCE = 'src/assets/logo.png'

/**
 * 应用版本。与 package.json 的 version 保持一致；改版本请同时改两处
 * （或后续改成读 package.json）。
 */
export const APP_VERSION = '0.1.0'

/** 窗口 / 托盘图标（打包后是 shell/assets/app.ico）。 */
export const BRAND_ICON = 'app.ico'

/** 品牌主色（对齐框架规范 deepseek-500）。 */
export const BRAND_COLOR_PRIMARY = '#4176e6'