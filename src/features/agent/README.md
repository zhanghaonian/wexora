# 智能体域（`src/features/agent`）

把 Wexora 后端的五个自研域（plans / tasks / tools / toolPermissions / memory）
与框架的 goal / subagent 域接到客户端装配里，并提供侧栏「智能体」页。

## 交付物

| 文件 | 作用 |
| --- | --- |
| `api-namespaces.ts` | 前后端 RPC 契约表（plans / tasks / tools / toolPermissions / memory），与后端 `server/src/methods/*` 同源 |
| `client.tsx` | `@wexora/client-agent` 插件：注册文案、把契约表合并进 `connection.api`、提供 `agentApi` 服务与页面注入面 `agentInjected()` |
| `host.ts` | 页面宿主面：`buildAgentHost(call)` 把 `connection.rpc.call('/api', …)`（或浏览器 fetch 回退）包成类型化方法 |
| `AgentSection.tsx` | 页面外壳：标题 + 八个标签页，按当前会话 / 工作区订阅框架 runtime |
| `tabs/PlansTab.tsx` | 计划：当前提案 + 事项增删改（行内编辑内容 / 备注）+ 批准 / 拒绝 / 取消 + 历史 |
| `tabs/TasksTab.tsx` | 任务板：逐条 CRUD（行内编辑内容 / 备注）与状态切换 |
| `tabs/ToolsTab.tsx` | 工具清单与启停 |
| `tabs/PermissionsTab.tsx` | 工具权限四档（default / allow / ask / deny）与恢复默认 |
| `tabs/ApprovalsTab.tsx` | 挂起的工具审批：只读列出 + 撤销（允许 / 拒绝在对话的审批卡里） |
| `tabs/GoalTab.tsx` | 目标：设定 / 编辑 / 暂停 / 继续 / 完成 / 受阻 / 清除 + 历史 |
| `tabs/SubagentsTab.tsx` | 子智能体：列出父子会话（模式 / 运行态 / 是否有子会话）+ 中断 |
| `tabs/MemoryTab.tsx` | 记忆：作用域过滤、检索、添加、行内编辑、删除、重置统计、查看注入片段 |
| `tabs/shared.tsx` | 文案解析、状态标签、按钮 / 空态 / 错误文本与整页 CSS |
| `locales.ts` | `agent.wexora` 文案命名空间（zh / en 键集一致） |

## 接线

- 名册入口 `@wexora/client-agent` 在 `src/features/chat/roster.ts`；
- 侧栏入口在 `src/features/sidebar-nav/SidebarNav.tsx`（`PageId = 'agent'`）；
- 页面由 `src/features/pages/PageHost.tsx` 渲染，注入面来自
  `src/features/pages/plugin.ts` 的 `agentInjected(ctx)`。

## 后端契约

| 域 | 方法 | 后端 |
| --- | --- | --- |
| plans | start / get / current / history / addItem / updateItem / removeItem / replaceItems / approve / reject / cancel | `server/src/methods/agentExtras.ts` |
| tasks | list / history / create / update / setStatus / remove / replace | `server/src/methods/agentExtras.ts` |
| tools | list / get / setEnabled | `server/src/methods/tools.ts` |
| toolPermissions | list / get / set / reset / describe | `server/src/methods/tools.ts` |
| approvals | pending / cancel | `server/src/methods/agentExtras.ts` |
| goals | create / edit / pause / resume / complete / clear / current / history / block | `server/src/methods.ts` + `server/src/methods/agentExtras.ts` |
| subagents | list / interrupt | `server/src/methods/subagents.ts` |
| memory | list / get / remember / forget / update / search / prompt / sessionState / resetStats | `server/src/methods/memory.ts` |

注意两个形状细节：

- `plan.addItem` 的事项在嵌套的 `item` 字段里（`{sessionId, proposalId, item:{content}}`），
  不是平铺的 `content`；
- `task.create` / `task.update` / `task.setStatus` 返回 `{ task }`，不是裸 `TaskItem`。

## 会话 / 工作区

计划与任务是会话级的：页面从框架的 `ctx.sessions.list.getSnapshot().current`
取当前会话 id；工作区作用域记忆从 `ctx.workspaces` + 当前会话推导当前工作区。
没有当前会话时，计划 / 任务 / 目标 / 审批标签页显示提示，记忆页仍可管理全局记忆。

## 实时刷新（会话投影）

计划 / 任务 / 目标不只靠挂载时拉一次 RPC：`agentInjected()` 暴露
`projectionFace(sessionId, key)`，页面用 `useProjection` 订阅框架的
`session.projection` 帧（host 侧计算、last-wins）。agent 在对话里改计划 /
任务 / 目标时，页面即时跟着变；RPC 只作为首屏与投影缺失时的回退。
