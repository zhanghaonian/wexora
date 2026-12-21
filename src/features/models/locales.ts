/**
 * 模型设置页的文案命名空间（`settings.models`）。
 *
 * 事实来源：`@deepseek-ai/dsh-client-ui-settings-models` 同名命名空间
 * （本机全局安装里的 README.zh.md / lib/types/client/locales.d.ts）。Wexora
 * 没有安装那个包，因此在这里镜像它的词典键，保证页面文案与官方一致。
 *
 * 词典形状受 `LocaleNamespaceMap` 约束：zh / en 必须键集完全一致，且与
 * `ModelsKey` 对齐，否则 `ctx.locale.register` 编译期报错。
 */

export const MODELS_NS = 'settings.models'

export const zh = {
  'nav': '模型',
  'title': '模型',
  'intro': '配置提供方与 API 密钥，管理模型列表，并把某个模型设为默认。',
  'providers': '提供方',
  'provider': '提供方',
  'apikey': 'API 密钥',
  'apikeyHint': '密钥只写入凭据存储（$DSH_HOME/.credentials.yaml），不会进入 settings.yaml。',
  'apiKeyEnv': '凭据引用',
  'baseUrl': 'API 地址',
  'baseUrlHint': '留空使用提供方默认端点。',
  'models': '模型列表',
  'modelsHint': '空列表表示使用该路由的内置目录。',
  'addModel': '添加模型',
  'modelId': '模型 ID',
  'modelName': '显示名称',
  'contextWindow': '上下文窗口',
  'maxTokens': '最大输出',
  'remove': '删除',
  'edit': '编辑',
  'close': '关闭',
  'apply': '应用',
  'saving': '保存中…',
  'saved': '已保存。',
  'cancel': '取消',
  'keyRequired': '请输入 API 密钥后继续。',
  'keyBlank': '密钥不能只包含空白字符。',
  'keyIllegalCharacters': '密钥含有非法字符（仅允许可打印 ASCII）。',
  'noProviders': '没有可配置的提供方。',
  'loading': '正在加载模型配置…',
  'error': '加载失败：{message}',
  'credentialError': '凭据状态读取失败：{message}',
  'readonly': '当前部署的设置或凭据为只读。',
  'discover': '获取可用模型',
  'testing': '正在测试连接…',
  'discoverEmpty': '提供方没有返回可用模型。',
  'discoverOk': '连接成功，获取到 {count} 个模型。',
  'discoverFailed': '连接失败：{message}',
  'addSelected': '添加所选',
  'selectAll': '全选',
  'deselectAll': '取消全选',
  'setDefault': '设为默认',
  'default': '默认',
  'defaultSet': '已把 {provider} / {model} 设为默认模型。',
  'defaultFailed': '设为默认失败：{message}',
  'protocol': 'API 协议',
} as const

export const en = {
  'nav': 'Models',
  'title': 'Models',
  'intro': 'Configure providers and API keys, manage the model list, and set a default model.',
  'providers': 'Providers',
  'provider': 'Provider',
  'apikey': 'API key',
  'apikeyHint': 'The key is written only to the credential store ($DSH_HOME/.credentials.yaml), never to settings.yaml.',
  'apiKeyEnv': 'Credential reference',
  'baseUrl': 'API base URL',
  'baseUrlHint': 'Leave empty to use the provider default endpoint.',
  'models': 'Model list',
  'modelsHint': 'An empty list serves this route’s built-in catalog.',
  'addModel': 'Add model',
  'modelId': 'Model ID',
  'modelName': 'Display name',
  'contextWindow': 'Context window',
  'maxTokens': 'Max output',
  'remove': 'Remove',
  'edit': 'Edit',
  'close': 'Close',
  'apply': 'Apply',
  'saving': 'Saving…',
  'saved': 'Saved.',
  'cancel': 'Cancel',
  'keyRequired': 'Enter an API key to continue.',
  'keyBlank': 'The key cannot be only whitespace.',
  'keyIllegalCharacters': 'The key contains illegal characters (printable ASCII only).',
  'noProviders': 'No configurable providers.',
  'loading': 'Loading model configuration…',
  'error': 'Failed to load: {message}',
  'credentialError': 'Failed to read credential state: {message}',
  'readonly': 'Settings or credentials are read-only in this deployment.',
  'discover': 'Fetch available models',
  'testing': 'Testing the connection…',
  'discoverEmpty': 'The provider returned no models.',
  'discoverOk': 'Connected. {count} models found.',
  'discoverFailed': 'Connection failed: {message}',
  'addSelected': 'Add selected',
  'selectAll': 'Select all',
  'deselectAll': 'Deselect all',
  'setDefault': 'Set default',
  'default': 'Default',
  'defaultSet': 'Set {provider} / {model} as the default model.',
  'defaultFailed': 'Failed to set the default: {message}',
  'protocol': 'API protocol',
} as const

export type ModelsKey = keyof typeof zh

// 注意：`src/features/chat/ambient.d.ts`（只读，不在本任务可改范围）为
// `@deepseek-ai/dsh-client-ui-slots` 声明了 `export = any` 的通配模块，真实
// 包类型被遮蔽，且该声明是「非模块实体」，无法在此 augmentation。因此这里不
// 合并 LocaleNamespaceMap，改用 locale 服务的非类型化 register/bind 重载。
