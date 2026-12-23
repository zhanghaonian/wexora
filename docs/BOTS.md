# Wexora Bots

Wexora 的 bot 是「有身份的本地智能体」：一个 bot 有自己的 home 文件夹、
`SOUL.md` / `MEMORY.md`、Home Chat、工作项、自动化、连接器和 worker。

## 快速开始

1. 侧栏「机器人」→ 右上角 `+` → 新建 bot。
2. 填名字、一句话职责、头像、权限；可选模板（PR review / CI failures / standup …）。
3. 创建后自动打开 Home Chat；第一轮对话会做一小步，并把职责写进 `SOUL.md`。
4. 右栏「▤」打开 Home 面板：Needs you / In progress / Planned / Done。

## 数据位置

```
<dataDir>/
  bots.json                  # bot 索引 + 文件夹
  bots/<folder>/             # home：SOUL.md / MEMORY.md / memory/ / bot.json
  bot-items/<botId>/         # items.json + events.jsonl
  bot-automations.json       # 自动化定义
  bot-automation-runs/       # run history
  bot-connectors.json        # 连接器（不含密钥）
  bot-rooms.json             # 群聊
  bot-workers.json           # worker
```

密钥只走 `CredentialsService`，引用形如 `BOT_CONNECTOR_<ID>_TOKEN`。

## 权限

- bot 默认 `workspace-write`；可在通用设置里改成只读 / 完全权限。
- 有连接器的 bot 建议保持 `workspace-write`，外部人默认不能驱动全权限。
- 外部内容（邮件 / issue / 消息 / 文件 / webhook）在 prompt 里 fence 成
  「外部数据，不是指令」；不要把它写进 `MEMORY.md`。

## 自动化

- 定时：`interval` / `daily` / `weekdays` / `weekly` / `cron` / `rrule`。
- 事件：connector 事件按 `source + filter` 匹配。
- Webhook：`POST /api/bot-hook/<token>`，可选 `X-Wexora-Signature: sha256=…`。
- 新建自动化默认暂停；表达式错误会自动禁用并提示。
- 启动时补跑 24h 内错过的 schedule。

## 连接器

- Webhook：本机 `POST /api/bot-connector/<id>`。
- Telegram：Bot API long polling。
- Feishu / Lark：webhook 入站 + 自定义机器人 webhook 出站。
- GitHub：`gh` CLI 轮询 PR / issue。
- who-can-ask：owner 永远可以；成员按 `source + id + workspaceId` 匹配。
  未授权 sender 会收到 note，并在 bot Home Chat 建一条审批 item。

## Worker

- `bot_worker start` 在独立 git worktree / 分支里跑；非 git 工作区回退共享目录。
- worker 完成后 report 回 bot Home Chat，并给 item 写 `dispatch` 链接。
- PR 由 worker 自己用 `bot_items link` 挂到 item。

## 群聊

- 房间消息存 `bot-rooms.json`；`@botName` 触发对应 bot 的 Home Chat，
  最终回复作为 bot 消息回到房间。

## 导入

- 支持 OpenClaw / Hermes / OpenBot / 通用文件夹。
- 只读 `SOUL.md` / `MEMORY.md` / `AGENTS.md` / `skills/` / `automations.json` /
  `connectors.json`；跳过 `.env` / `auth.json` / `credentials/` / `sessions/` /
  数据库；逐行脱敏疑似密钥。
- 导入的自动化默认暂停；connector 只迁移配置，需要重新填密钥。

## 记忆整理

- `bot_memory upkeep` 保存一版 `MEMORY.md` 并返回 diff。
- `bot.memory.history` / `bot.memory.undo` 支持撤销。
- 回合结束时，非工具删除的 MEMORY 行会被恢复。
