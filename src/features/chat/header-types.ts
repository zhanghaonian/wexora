/**
 * 自绘会话头需要的框架服务子集。
 *
 * 这里只声明 Wexora 自绘部件真正用到的几个方法，避免把框架的内部类型
 * （`LayoutController` / `SessionRuntime` 等）拉进对话域的类型面。运行期由
 * `boot.ts` 从 cordis `ctx` 里取真实服务填进来。
 */

/** `ctx.layout`（ui-layout 的 LayoutController）中与会话头相关的部分。 */
export interface ConversationLayoutService {
  /** 切换左侧栏（0 ↔ 契约宽度；窄屏切换窄栏展开）。 */
  toggleSidebar(): void
  /** 打开右侧详情面板（工具详情）。 */
  openDetails(): void
  /** 关闭右侧详情面板。 */
  closeDetails(): void
}
