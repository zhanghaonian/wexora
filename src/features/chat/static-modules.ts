/**
 * 浏览器平台模块种子（对应 `@deepseek-ai/dsh-client-web` 的 `getStaticModules`）。
 *
 * 这些模块是全部 client bundle 的隐式 external：bundle 工厂用
 * `require("react")` / `require("@deepseek-ai/cordis")` 等拿到的就是这里播下的
 * 同一实例，因此 React / Cordis / slots / primitives 在整个客户端里只有一份。
 *
 * 顺序与内容必须与 dsh-client-web 的 `PLATFORM_MODULES` 一致：
 *   react, react/jsx-runtime, react-dom, react-dom/client,
 *   @deepseek-ai/cordis, @deepseek-ai/dsh-client-ui-slots,
 *   @deepseek-ai/dsh-client-ui-primitives
 */

import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as Cordis from '@deepseek-ai/cordis'
import * as UiSlots from '@deepseek-ai/dsh-client-ui-slots'
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives'

/** 模块说明符 → 导出实体。 */
export function getStaticModules(): Record<string, unknown> {
  return {
    react: React,
    'react/jsx-runtime': ReactJsxRuntime,
    'react-dom': ReactDom,
    'react-dom/client': ReactDomClient,
    '@deepseek-ai/cordis': Cordis,
    '@deepseek-ai/dsh-client-ui-slots': UiSlots,
    '@deepseek-ai/dsh-client-ui-primitives': UiPrimitives,
  }
}
