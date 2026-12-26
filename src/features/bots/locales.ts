import { registerLocalDict } from '../i18n-bridge'
/**
 * bot 域文案（zh / en）。
 *
 * 与 `mcp-skills` / `agent` 同一条 locale 装配链：client 插件 apply 时注册，
 * 页面与侧栏通过 `ctx.locale.bind(BOTS_NS)` 取 `t`。
 */

export const BOTS_NS = 'wexora-bots'

export type BotsDict = {
  title: string
  sidebarSectionTitle: string
  subtitle: string
  newBot: string
  botName: string
  botNamePlaceholder: string
  purpose: string
  purposePlaceholder: string
  avatar: string
  initials: string
  emoji: string
  color: string
  permission: string
  permissionDefault: string
  permissionReadOnly: string
  permissionWorkspaceWrite: string
  permissionDanger: string
  create: string
  cancel: string
  save: string
  saved: string
  delete: string
  deleteHome: string
  settings: string
  general: string
  memory: string
  soul: string
  soulHint: string
  memoryMd: string
  memoryHint: string
  topics: string
  noBots: string
  noBotsHint: string
  open: string
  newChat: string
  paused: string
  idle: string
  running: string
  firstRun: string
  botId: string
  folder: string
  duplicate: string
  selectBot: string
  error: string
  creating: string
  deleting: string
  deleteConfirm: string
  noItems: string
  itemDescription: string
  needsYou: string
  answerPlaceholder: string
  answer: string
  comment: string
  link: string
  add: string
  assign: string
  events: string
  automations: string
  connectors: string
  members: string
  newAutomation: string
  automationName: string
  automationKind: string
  schedule: string
  event: string
  webhook: string
  scheduleKind: string
  scheduleExpr: string
  autoChatTarget: string
  autoChatNewEachRun: string
  autoReportTarget: string
  autoReportNone: string
  autoReportHomeChat: string
  autoReportConnector: string
  autoSigningSecretRef: string
  autoTimeZone: string
  autoSystemTimeZone: string
  prompt: string
  enabled: string
  pausedState: string
  runNow: string
  history: string
  noAutomations: string
  nextRun: string
  lastRun: string
  noConnectors: string
  newConnector: string
  service: string
  credential: string
  config: string
  howToAsk: string
  inboundUrl: string
  test: string
  noMembers: string
  newMember: string
  memberId: string
  memberName: string
  source: string
  workspace: string
  remove: string
  workers: string
  rooms: string
  folders: string
  usage: string
  audit: string
  notifications: string
  openHome: string
  pause: string
  resume: string
  searchPlaceholder: string
  ungrouped: string
  noResults: string
  searchBots: string
  searchItems: string
  searchChats: string
  import: string
  refresh: string
  identity: string
  identityHint: string
  runtime: string
  runtimeHint: string
  details: string
  homeFolder: string
  createdAt: string
  updatedAt: string
  dangerTitle: string
  dangerHint: string
  notificationsHint: string
  saving: string
  createEnabled: string
  runHistory: string
  noRuns: string
  webhookUrl: string
  testOk: string
  testFailed: string
  workerPrompt: string
  workerItem: string
  workerWorktree: string
  noWorkers: string
  stop: string
  continue: string
  roomName: string
  roomMembers: string
  noRooms: string
  folderName: string
  noFolders: string
  rename: string
  moveUp: string
  moveDown: string
  usageCalls: string
  usageTokens: string
  usageCost: string
  usageSessions: string
  usageByModel: string
  noUsage: string
  auditOutcome: string
  auditTarget: string
  auditTime: string
  noAudit: string
  connectorName: string
  connectorConfig: string
  noConnectorsHint: string
  noAutomationsHint: string
  noMembersHint: string
  noWorkersHint: string
  noRoomsHint: string
  noFoldersHint: string
  noAuditHint: string
  noUsageHint: string
  deleteTitle: string
  deleteBody: string
  undo: string
  lookAround: string
  memoryUpkeep: string
  sharedDir: string
  template: string
  fromScratch: string
  close: string
  planned: string
  inProgress: string
  waitingOnExternal: string
  needsYou2: string
  done: string
  canceled: string
  file: string
  botFolderPath: string
  newBotName: string
  none: string
  p0ItemsNeedYou: string
  homePanel: string
  newGroupChat: string
  newFolder: string
  callbackUrlOptional: string
  feishuCustomBotWebhookUrl: string
  inProgress2: string
  planned2: string
  done2: string
  addAWorkItemTo: string
  workItemTitle: string
  waitingForYourAnswer: string
  answer2: string
  chooseTheBotFolderTo: string
  importBot: string
  select: string
  read: string
  skills: string
  automations2: string
  pausedByDefaultConnectors: string
  reconnectRequired: string
  skipped: string
  workItemP0: string
  ownerOrBotId: string
  noMessagesYetMentionA: string
  botnameMessage: string
  message: string
  groupName: string
  folderName2: string
  runs: string
}

export const zh: BotsDict = {
  title: '机器人',
  sidebarSectionTitle: '我的 Bot',
  subtitle: '有身份的 bot：SOUL / MEMORY、专属 Home Chat。',
  newBot: '新建 bot',
  botName: '名字',
  botNamePlaceholder: '例如：Scout',
  purpose: '一句话职责',
  purposePlaceholder: '盯 PR、CI 和 bug，先报告再动手',
  avatar: '头像',
  initials: '首字母',
  emoji: 'Emoji',
  color: '底色',
  permission: '权限',
  permissionDefault: '跟随默认',
  permissionReadOnly: '仅可查看',
  permissionWorkspaceWrite: '工作区内修改',
  permissionDanger: '完全权限',
  create: '创建',
  cancel: '取消',
  save: '保存',
  saved: '已保存',
  delete: '删除 bot',
  deleteHome: '同时删除 home 文件夹',
  settings: '设置',
  general: '通用',
  memory: '记忆',
  soul: 'SOUL.md',
  soulHint: '我是谁、怎么工作、什么要问。下一轮对话生效。',
  memoryMd: 'MEMORY.md',
  memoryHint: '一行一个事实，带日期。不要写入密钥。',
  topics: '主题文件',
  noBots: '还没有 bot',
  noBotsHint: '点右上角「新建 bot」，给它一个名字和职责。',
  open: '打开',
  newChat: '新对话',
  paused: '已暂停',
  idle: '空闲',
  running: '工作中',
  firstRun: '首次运行',
  botId: 'Bot ID',
  folder: 'Home 文件夹',
  duplicate: '复制',
  selectBot: '选择一个 bot 查看设置',
  error: '出错了',
  creating: '创建中…',
  deleting: '删除中…',
  deleteConfirm: '删除后不可恢复。保留 home 文件夹可以以后重新导入。',
  noItems: '还没有工作项。',
  itemDescription: '描述这个工作项…',
  needsYou: '需要你决定',
  answerPlaceholder: '你的回答…',
  answer: '回答',
  comment: '评论',
  link: '链接',
  add: '添加',
  assign: '改派',
  events: '事件',
  automations: '自动化',
  connectors: '连接器',
  members: '谁可以提问',
  newAutomation: '新建自动化',
  automationName: '名字',
  automationKind: '类型',
  schedule: '定时',
  event: '事件',
  webhook: 'Webhook',
  scheduleKind: '时间类型',
  scheduleExpr: '时间表达式',
  autoChatTarget: '目标会话',
  autoChatNewEachRun: '每次新建会话',
  autoReportTarget: '结果回报',
  autoReportNone: '不回报（只记历史）',
  autoReportHomeChat: 'Bot 主页会话（Home Chat）',
  autoReportConnector: '连接器（指定 ID）',
  autoSigningSecretRef: '签名密钥引用（Credentials ref）',
  autoTimeZone: '时区',
  autoSystemTimeZone: '系统默认时区',
  prompt: 'Prompt',
  enabled: '启用',
  pausedState: '已暂停',
  runNow: '立即运行',
  history: '历史',
  noAutomations: '还没有自动化。',
  nextRun: '下次运行',
  lastRun: '上次运行',
  noConnectors: '还没有连接器。',
  newConnector: '添加连接器',
  service: '服务',
  credential: '凭据 / Token',
  config: '配置',
  howToAsk: '怎么叫我',
  inboundUrl: '入站 URL',
  test: '测试',
  noMembers: '只有 owner 可以提问。',
  newMember: '添加成员',
  memberId: '成员 ID',
  memberName: '显示名',
  source: '来源',
  workspace: '工作区',
  remove: '移除',
  workers: 'Workers',
  rooms: '群聊',
  folders: '文件夹',
  usage: '用量',
  audit: '审计',
  notifications: '需要你时通知',
  openHome: '打开 Home Chat',
  pause: '暂停',
  resume: '恢复',
  searchPlaceholder: '搜索 bot / 工作项 / 会话…',
  ungrouped: '未分组',
  noResults: '没有匹配结果。',
  searchBots: '机器人',
  searchItems: '工作项',
  searchChats: '会话',
  import: '导入',
  refresh: '刷新',
  identity: '身份',
  identityHint: '名字和职责会显示在列表与对话里。',
  runtime: '运行',
  runtimeHint: '权限、分组与通知。',
  details: '标识',
  homeFolder: 'Home 文件夹',
  createdAt: '创建时间',
  updatedAt: '更新时间',
  dangerTitle: '危险操作',
  dangerHint: '删除后不可恢复。保留 home 文件夹可以以后重新导入。',
  notificationsHint: '需要你时弹出系统通知。',
  saving: '保存中…',
  createEnabled: '创建后启用',
  runHistory: '运行历史',
  noRuns: '还没有运行记录。',
  webhookUrl: 'Webhook URL',
  testOk: '连接正常',
  testFailed: '测试失败',
  workerPrompt: '给 worker 的任务…',
  workerItem: '工作项 UID（可选）',
  workerWorktree: '独立 worktree',
  noWorkers: '还没有 worker。',
  stop: '停止',
  continue: '继续',
  roomName: '房间名',
  roomMembers: '成员',
  noRooms: '还没有群聊。',
  folderName: '文件夹名',
  noFolders: '还没有文件夹。',
  rename: '改名',
  moveUp: '上移',
  moveDown: '下移',
  usageCalls: '调用',
  usageTokens: 'Tokens',
  usageCost: '成本',
  usageSessions: '会话',
  usageByModel: '按模型',
  noUsage: '还没有用量记录。',
  auditOutcome: '结果',
  auditTarget: '对象',
  auditTime: '时间',
  noAudit: '还没有审计记录。',
  connectorName: '连接器名字',
  connectorConfig: '配置',
  noConnectorsHint: '添加 webhook / Telegram / 飞书 / GitHub，让外部消息能找这个 bot。',
  noAutomationsHint: '定时、事件或 webhook 触发，让 bot 自己干活。',
  noMembersHint: 'owner 永远可以提问；这里添加的是连接器里的外部用户。',
  noWorkersHint: '派一个 worker 在独立会话里跑任务。',
  noRoomsHint: '建一个群聊，让多个 bot 一起讨论。',
  noFoldersHint: '用文件夹给 bot 分组。',
  noAuditHint: '创建、修改、自动化与连接器的操作都会记录在这里。',
  noUsageHint: '用量按这个 bot 的会话聚合。',
  deleteTitle: '删除 bot？',
  deleteBody: '删除后不可恢复。保留 home 文件夹可以以后重新导入。',
  undo: '撤销',
  lookAround: '只读巡检',
  memoryUpkeep: '整理记忆',
  sharedDir: '共享目录（未隔离）',
  template: '模板',
  fromScratch: '从零开始',
  close: '关闭',
  planned: '计划中',
  inProgress: '进行中',
  waitingOnExternal: '等待外部',
  needsYou2: '需要你',
  done: '已完成',
  canceled: '已取消',
  file: '文件',


  botFolderPath: 'bot 文件夹路径',
  newBotName: '新 bot 名字',
  none: '无',
  p0ItemsNeedYou: '{p0} 项需要你',
  homePanel: 'Home 面板',
  newGroupChat: '新建群聊',
  newFolder: '新建文件夹',
  callbackUrlOptional: 'callback URL（可选）',
  feishuCustomBotWebhookUrl: '飞书自定义机器人 webhook URL',
  inProgress2: '进行中 ·',
  planned2: '计划 ·',
  done2: '完成',
  addAWorkItemTo: '给 bot 加一个工作项…',
  workItemTitle: '工作项标题',
  waitingForYourAnswer: '等待你的回答',
  answer2: '回答…',
  chooseTheBotFolderTo: '选择要导入的 bot 文件夹',
  importBot: '导入 bot',
  select: '选择',
  read: '读取',
  skills: '技能：',
  automations2: '· 自动化：',
  pausedByDefaultConnectors: '（默认暂停）· 连接器：',
  reconnectRequired: '（需重新连接）',
  skipped: '跳过：',
  workItemP0: '工作项 #{p0}',
  ownerOrBotId: 'owner 或 bot id',
  noMessagesYetMentionA: '还没有消息。用 @botName 叫一个 bot。',
  botnameMessage: '@botName 消息…',
  message: '消息',
  groupName: '群聊名字',
  folderName2: '文件夹名字',
  runs: '次 ·',
}

export const en: BotsDict = {
  title: 'Bots',
  sidebarSectionTitle: 'My Bots',
  subtitle: 'Bots with identity: SOUL / MEMORY and a dedicated Home Chat.',
  newBot: 'New bot',
  botName: 'Name',
  botNamePlaceholder: 'e.g. Scout',
  purpose: 'Purpose',
  purposePlaceholder: 'Watch PRs, CI and bugs; report before acting',
  avatar: 'Avatar',
  initials: 'Initials',
  emoji: 'Emoji',
  color: 'Color',
  permission: 'Permission',
  permissionDefault: 'Follow default',
  permissionReadOnly: 'Read only',
  permissionWorkspaceWrite: 'Workspace write',
  permissionDanger: 'Full access',
  create: 'Create',
  cancel: 'Cancel',
  save: 'Save',
  saved: 'Saved',
  delete: 'Delete bot',
  deleteHome: 'Also delete the home folder',
  settings: 'Settings',
  general: 'General',
  memory: 'Memory',
  soul: 'SOUL.md',
  soulHint: 'Who this bot is, how it works, when to ask. Applies next turn.',
  memoryMd: 'MEMORY.md',
  memoryHint: 'One fact per line, dated. Never store secrets.',
  topics: 'Topic files',
  noBots: 'No bots yet',
  noBotsHint: 'Click “New bot” to give it a name and a purpose.',
  open: 'Open',
  newChat: 'New chat',
  paused: 'Paused',
  idle: 'Idle',
  running: 'Working',
  firstRun: 'First run',
  botId: 'Bot ID',
  folder: 'Home folder',
  duplicate: 'Duplicate',
  selectBot: 'Select a bot to see its settings',
  error: 'Something went wrong',
  creating: 'Creating…',
  deleting: 'Deleting…',
  deleteConfirm: 'This cannot be undone. Keep the home folder to import it later.',
  noItems: 'No items yet.',
  itemDescription: 'Describe this item…',
  needsYou: 'Needs you',
  answerPlaceholder: 'Your answer…',
  answer: 'Answer',
  comment: 'Comment',
  link: 'Link',
  add: 'Add',
  assign: 'Assign',
  events: 'Events',
  automations: 'Automations',
  connectors: 'Connectors',
  members: 'Who can ask',
  newAutomation: 'New automation',
  automationName: 'Name',
  automationKind: 'Kind',
  schedule: 'Schedule',
  event: 'Event',
  webhook: 'Webhook',
  scheduleKind: 'Schedule kind',
  scheduleExpr: 'Schedule expression',
  autoChatTarget: 'Target chat',
  autoChatNewEachRun: 'New chat each run',
  autoReportTarget: 'Report result to',
  autoReportNone: 'Do not report (history only)',
  autoReportHomeChat: 'Bot Home Chat',
  autoReportConnector: 'Connector (by ID)',
  autoSigningSecretRef: 'Signing secret ref (Credentials ref)',
  autoTimeZone: 'Time zone',
  autoSystemTimeZone: 'System time zone',
  prompt: 'Prompt',
  enabled: 'Enabled',
  pausedState: 'Paused',
  runNow: 'Run now',
  history: 'History',
  noAutomations: 'No automations yet.',
  nextRun: 'Next run',
  lastRun: 'Last run',
  noConnectors: 'No connectors yet.',
  newConnector: 'Add connector',
  service: 'Service',
  credential: 'Credential / Token',
  config: 'Config',
  howToAsk: 'How to ask',
  inboundUrl: 'Inbound URL',
  test: 'Test',
  noMembers: 'Only the owner can ask.',
  newMember: 'Add member',
  memberId: 'Member ID',
  memberName: 'Display name',
  source: 'Source',
  workspace: 'Workspace',
  remove: 'Remove',
  workers: 'Workers',
  rooms: 'Rooms',
  folders: 'Folders',
  usage: 'Usage',
  audit: 'Audit',
  notifications: 'Notify when needs you',
  openHome: 'Open Home Chat',
  pause: 'Pause',
  resume: 'Resume',
  searchPlaceholder: 'Search bots / items / chats…',
  ungrouped: 'Ungrouped',
  noResults: 'No matches.',
  searchBots: 'Bots',
  searchItems: 'Items',
  searchChats: 'Chats',
  import: 'Import',
  refresh: 'Refresh',
  identity: 'Identity',
  identityHint: 'The name and purpose show up in the list and in chat.',
  runtime: 'Runtime',
  runtimeHint: 'Permission, folder and notifications.',
  details: 'Details',
  homeFolder: 'Home folder',
  createdAt: 'Created',
  updatedAt: 'Updated',
  dangerTitle: 'Danger zone',
  dangerHint: 'This cannot be undone. Keep the home folder to import it later.',
  notificationsHint: 'Show a system notification when this bot needs you.',
  saving: 'Saving…',
  createEnabled: 'Enable after creating',
  runHistory: 'Run history',
  noRuns: 'No runs yet.',
  webhookUrl: 'Webhook URL',
  testOk: 'Connection OK',
  testFailed: 'Test failed',
  workerPrompt: 'Task for the worker…',
  workerItem: 'Item UID (optional)',
  workerWorktree: 'Isolated worktree',
  noWorkers: 'No workers yet.',
  stop: 'Stop',
  continue: 'Continue',
  roomName: 'Room name',
  roomMembers: 'Members',
  noRooms: 'No rooms yet.',
  folderName: 'Folder name',
  noFolders: 'No folders yet.',
  rename: 'Rename',
  moveUp: 'Move up',
  moveDown: 'Move down',
  usageCalls: 'Calls',
  usageTokens: 'Tokens',
  usageCost: 'Cost',
  usageSessions: 'Sessions',
  usageByModel: 'By model',
  noUsage: 'No usage yet.',
  auditOutcome: 'Outcome',
  auditTarget: 'Target',
  auditTime: 'Time',
  noAudit: 'No audit entries.',
  connectorName: 'Connector name',
  connectorConfig: 'Config',
  noConnectorsHint: 'Add a webhook / Telegram / Feishu / GitHub connector so outside messages can reach this bot.',
  noAutomationsHint: 'Schedules, events or webhooks that make this bot work on its own.',
  noMembersHint: 'The owner can always ask; add external users from connectors here.',
  noWorkersHint: 'Dispatch a worker to run a task in its own session.',
  noRoomsHint: 'Create a room so several bots can talk together.',
  noFoldersHint: 'Group bots with folders.',
  noAuditHint: 'Creates, updates, automations and connectors are recorded here.',
  noUsageHint: 'Usage is aggregated over this bot’s sessions.',
  deleteTitle: 'Delete bot?',
  deleteBody: 'This cannot be undone. Keep the home folder to import it later.',
  undo: 'Undo',
  lookAround: 'Read-only sweep',
  memoryUpkeep: 'Tidy memory',
  sharedDir: 'Shared directory (not isolated)',
  template: 'Template',
  fromScratch: 'Start from scratch',
  close: 'Close',
  planned: 'Planned',
  inProgress: 'In progress',
  waitingOnExternal: 'Waiting on external',
  needsYou2: 'Needs you',
  done: 'Done',
  canceled: 'Canceled',
  file: 'File',


  botFolderPath: 'Bot folder path',
  newBotName: 'New bot name',
  none: 'None',
  p0ItemsNeedYou: '{p0} items need you',
  homePanel: 'Home panel',
  newGroupChat: 'New group chat',
  newFolder: 'New folder',
  callbackUrlOptional: 'Callback URL (optional)',
  feishuCustomBotWebhookUrl: 'Feishu custom bot webhook URL',
  inProgress2: ' in progress ·',
  planned2: ' planned ·',
  done2: 'done',
  addAWorkItemTo: 'Add a work item to the bot…',
  workItemTitle: 'Work item title',
  waitingForYourAnswer: 'Waiting for your answer',
  answer2: 'Answer…',
  chooseTheBotFolderTo: 'Choose the bot folder to import',
  importBot: 'Import bot',
  select: 'Select',
  read: 'Read',
  skills: 'Skills: ',
  automations2: ' · Automations: ',
  pausedByDefaultConnectors: '(paused by default) · Connectors: ',
  reconnectRequired: '(reconnect required)',
  skipped: 'Skipped: ',
  workItemP0: 'Work item #{p0}',
  ownerOrBotId: 'owner or bot id',
  noMessagesYetMentionA: 'No messages yet. Mention a bot with @botName.',
  botnameMessage: '@botName message…',
  message: 'Message',
  groupName: 'Group name',
  folderName2: 'Folder name',
  runs: ' runs ·',
}

export type BotsKey = keyof BotsDict
export type Translate = (key: BotsKey) => string

registerLocalDict(BOTS_NS, zh, en)
