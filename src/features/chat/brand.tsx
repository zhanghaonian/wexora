/**
 * 品牌 seam。
 *
 * 对话域不自己画品牌；这里只暴露一个可替换的 `<BrandMark/>` 与两个常量，供
 * A5 的 brand 模块接入。logo 源图是 `D:\Wexora\src\assets\logo.png`，构建后落在
 * `web/logo.png`（vite base `/static/`），所以运行时地址是 `/static/logo.png`。
 *
 * 待 A5 就绪后：把 `BRAND_LOGO_SRC` / `BRAND_NAME` 指向 `@/brand` 的
 * `BRAND_LOGO` / `BRAND_NAME` 即可，本文件其余代码不用改。
 */

import { BRAND_LOGO, BRAND_NAME } from '@/brand'

export const BRAND_LOGO_SRC = BRAND_LOGO

export { BRAND_NAME }

export interface BrandMarkProps {
  /** 方形 logo 边长（px）。 */
  size?: number
}

/** 占位品牌标记：仅一个 logo 图片 + 产品名，供对话页左上角/空状态引用。 */
export function BrandMark({ size = 18 }: BrandMarkProps): React.JSX.Element {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontFamily: 'var(--wx-font-sans)',
        fontSize: 'var(--wx-text-caption)',
        lineHeight: 1,
        fontWeight: 600,
        color: 'var(--wx-label-tertiary)',
        whiteSpace: 'nowrap',
      }}
    >
      <img
        src={BRAND_LOGO_SRC}
        alt={BRAND_NAME}
        width={size}
        height={size}
        style={{ display: 'block', objectFit: 'contain', borderRadius: 'var(--wx-radius-small)' }}
      />
      <span>{BRAND_NAME}</span>
    </span>
  )
}
