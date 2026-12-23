/**
 * 内置提供方目录。
 *
 * 对齐 pi-ai 内置 catalog：每个 route 有 id / 名称 / 默认端点 / 协议 /
 * 环境变量凭据名 / 模型清单。Wexora 只内置常见 route，其余由用户在工作台
 * 里自助登记（`settings.mutate` + `credentials.set`）。
 */

export interface CatalogModel {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
}

export interface CatalogProvider {
  id: string
  name: string
  baseUrl: string
  /** 默认协议；用户可在设置里改。 */
  api: string
  /** 该 route 习惯绑定的凭据环境变量（仅作默认 apiKeyEnv 建议）。 */
  envKey?: string
  models: CatalogModel[]
}

const OPENAI: CatalogModel[] = [
  { id: 'gpt-4o', name: 'GPT-4o', contextWindow: 128_000, maxTokens: 16_384 },
  { id: 'gpt-4o-mini', name: 'GPT-4o mini', contextWindow: 128_000, maxTokens: 16_384 },
  { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 1_047_576, maxTokens: 32_768 },
  { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', contextWindow: 1_047_576, maxTokens: 32_768 },
  { id: 'o1', name: 'o1', contextWindow: 200_000, maxTokens: 100_000 },
  { id: 'o3-mini', name: 'o3-mini', contextWindow: 200_000, maxTokens: 100_000 },
]

const ANTHROPIC: CatalogModel[] = [
  { id: 'claude-opus-4-5-20251101', name: 'Claude Opus 4.5', contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'claude-sonnet-4-5-20250929', name: 'Claude Sonnet 4.5', contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'claude-3-7-sonnet-20250219', name: 'Claude 3.7 Sonnet', contextWindow: 200_000, maxTokens: 64_000 },
]

const DEEPSEEK: CatalogModel[] = [
  { id: 'deepseek-chat', name: 'DeepSeek V3', contextWindow: 128_000, maxTokens: 8192 },
  { id: 'deepseek-reasoner', name: 'DeepSeek R1', contextWindow: 128_000, maxTokens: 8192 },
]

const QWEN: CatalogModel[] = [
  { id: 'qwen-max', name: 'Qwen Max', contextWindow: 32_768, maxTokens: 8192 },
  { id: 'qwen-plus', name: 'Qwen Plus', contextWindow: 131_072, maxTokens: 8192 },
  { id: 'qwen-turbo', name: 'Qwen Turbo', contextWindow: 1_000_000, maxTokens: 8192 },
]

const MOONSHOT: CatalogModel[] = [
  { id: 'moonshot-v1-8k', name: 'Moonshot v1 8K', contextWindow: 8192, maxTokens: 4096 },
  { id: 'moonshot-v1-32k', name: 'Moonshot v1 32K', contextWindow: 32_768, maxTokens: 4096 },
  { id: 'moonshot-v1-128k', name: 'Moonshot v1 128K', contextWindow: 131_072, maxTokens: 4096 },
]

const ZHIPU: CatalogModel[] = [
  { id: 'glm-4-plus', name: 'GLM-4 Plus', contextWindow: 128_000, maxTokens: 4096 },
  { id: 'glm-4-air', name: 'GLM-4 Air', contextWindow: 128_000, maxTokens: 4096 },
  { id: 'glm-4-flash', name: 'GLM-4 Flash', contextWindow: 128_000, maxTokens: 4096 },
]

const MINIMAX: CatalogModel[] = [
  { id: 'MiniMax-M1', name: 'MiniMax M1', contextWindow: 1_000_000, maxTokens: 8192 },
  { id: 'MiniMax-Text-01', name: 'MiniMax Text 01', contextWindow: 1_000_000, maxTokens: 8192 },
]

const LONGCAT: CatalogModel[] = [
  { id: 'LongCat-Flash-Chat', name: 'LongCat Flash Chat', contextWindow: 128_000, maxTokens: 8192 },
  { id: 'LongCat-Flash-Omni', name: 'LongCat Flash Omni', contextWindow: 128_000, maxTokens: 8192 },
  { id: 'LongCat-8B-128K-Chat', name: 'LongCat 8B 128K', contextWindow: 131_072, maxTokens: 8192 },
]

// P1-6：Gemini / Bedrock 的内置模型目录。
const GEMINI: CatalogModel[] = [
  { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash', contextWindow: 1_048_576, maxTokens: 8_192 },
]

const BEDROCK: CatalogModel[] = [
  { id: 'anthropic.claude-sonnet-4-20250514-v1:0', name: 'Claude Sonnet 4', contextWindow: 200_000, maxTokens: 64_000 },
  { id: 'anthropic.claude-opus-4-1-20250805-v1:0', name: 'Claude Opus 4.1', contextWindow: 200_000, maxTokens: 32_000 },
  { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', name: 'Claude Sonnet 4.5', contextWindow: 200_000, maxTokens: 64_000 },
]

/** 内置目录，按展示顺序。 */
export const BUILTIN_PROVIDERS: readonly CatalogProvider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    api: 'openai-completions',
    envKey: 'DEEPSEEK_API_KEY',
    models: DEEPSEEK,
  },
  {
    id: 'longcat',
    name: 'LongCat',
    baseUrl: 'https://api.longcat.chat/openai',
    api: 'openai-completions',
    envKey: 'LONGCAT_API_KEY',
    models: LONGCAT,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    api: 'openai-completions',
    envKey: 'OPENAI_API_KEY',
    models: OPENAI,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    api: 'anthropic-messages',
    envKey: 'ANTHROPIC_API_KEY',
    models: ANTHROPIC,
  },
  {
    id: 'qwen',
    name: 'Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api: 'openai-completions',
    envKey: 'DASHSCOPE_API_KEY',
    models: QWEN,
  },
  {
    id: 'moonshot',
    name: 'Moonshot',
    baseUrl: 'https://api.moonshot.cn/v1',
    api: 'openai-completions',
    envKey: 'MOONSHOT_API_KEY',
    models: MOONSHOT,
  },
  {
    id: 'zhipu',
    name: 'Zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    api: 'openai-completions',
    envKey: 'ZHIPU_API_KEY',
    models: ZHIPU,
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    baseUrl: 'https://api.minimax.chat/v1',
    api: 'openai-completions',
    envKey: 'MINIMAX_API_KEY',
    models: MINIMAX,
  },
  {
    id: 'ollama',
    name: 'Ollama',
    baseUrl: 'http://localhost:11434',
    api: 'ollama',
    models: [],
  },
  // P1-6：Gemini / Azure / Bedrock。
  {
    id: 'gemini',
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    api: 'gemini-generateContent',
    envKey: 'GEMINI_API_KEY',
    models: GEMINI,
  },
  {
    id: 'azure-openai',
    name: 'Azure OpenAI',
    baseUrl: 'https://YOUR_RESOURCE.openai.azure.com',
    api: 'azure-openai',
    envKey: 'AZURE_OPENAI_API_KEY',
    models: [],
  },
  {
    id: 'bedrock',
    name: 'AWS Bedrock',
    baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    api: 'bedrock-converse',
    envKey: 'AWS_ACCESS_KEY_ID',
    models: BEDROCK,
  },
]

const byId = new Map(BUILTIN_PROVIDERS.map((provider) => [provider.id, provider]))

/** 取内置 route；用户自定义 route 不在此列。 */
export function builtinProvider(id: string): CatalogProvider | undefined {
  return byId.get(id)
}

export function allBuiltinProviders(): readonly CatalogProvider[] {
  return BUILTIN_PROVIDERS
}
