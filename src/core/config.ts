// Env → typed config. Accepts the Python app's env files as-is (e.g. a
// postgresql+asyncpg:// DATABASE_URL) so both stacks can share one .env during cutover.
const env = process.env;
const str = (k: string, d = '') => (env[k] ?? d).trim();
const num = (k: string, d: number) => (env[k]?.trim() ? Number(env[k]) : d);
const bool = (k: string, d: boolean) => (env[k]?.trim() ? /^(1|true|yes|on)$/i.test(env[k]!.trim()) : d);
const list = (k: string) => {
  const raw = str(k);
  if (raw.startsWith('[')) return JSON.parse(raw) as string[];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
};

export const config = {
  port: num('PORT', 8000),
  databaseUrl: str('DATABASE_URL', 'postgres://postgres:localdevpassword@localhost:5433/courses')
    .replace(/^postgresql\+\w+:/, 'postgresql:'),
  jwtSecret: str('JWT_SECRET'),
  apiKey: str('API_KEY'),
  allowedOrigins: list('ALLOWED_ORIGINS'),
  maxPdfBytes: num('MAX_PDF_SIZE_MB', 50) * 1024 * 1024,
  uploadsDir: str('UPLOADS_DIR', './data/uploads'),
  outputDir: str('OUTPUT_DIR', './output/videos'),

  bedrock: {
    accessKey: str('AWS_BEDROCK_ACCESS_KEY'),
    secretKey: str('AWS_BEDROCK_SECRET_ACCESS_KEY'),
    region: str('AWS_BEDROCK_REGION', 'us-west-2'),
    model: str('AWS_BEDROCK_MODEL', 'global.anthropic.claude-sonnet-4-5-20250929-v1:0'),
    executorModel: str('AWS_BEDROCK_EXECUTOR_MODEL') || str('AWS_BEDROCK_MODEL', 'global.anthropic.claude-sonnet-4-5-20250929-v1:0'),
  },
  llmConcurrency: num('LLM_CONCURRENCY', 12),
  plannerContextTokens: num('PLANNER_CONTEXT_TOKENS', 8_000),
  executorModuleContextTokens: num('EXECUTOR_MODULE_CONTEXT_TOKENS', 8_000),
  summariseThresholdTokens: num('SUMMARISE_THRESHOLD_TOKENS', 80_000),

  llamaCloudApiKey: str('LLAMA_CLOUD_API_KEY'),

  mainApiBaseUrl: str('MAIN_API_BASE_URL').replace(/\/+$/, ''),
  checkCredits: bool('CHECK_CREDITS', true),
  courseCreditCost: num('AI_COURSE_CREDIT_COST', 1),
  videoCreditCost: num('AI_VIDEO_CREDIT_COST', 1),

  openrouter: {
    apiKey: str('OPENROUTER_API_KEY'),
    baseUrl: str('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
    videoModel: str('OPENROUTER_VIDEO_MODEL', 'bytedance/seedance-2.0'),
    clipMaxWaitSeconds: num('VIDEO_CLIP_MAX_WAIT_SECONDS', 600),
  },

  courseWorkers: num('COURSE_WORKER_CONCURRENCY', 3),
  videoWorkers: num('VIDEO_WORKER_CONCURRENCY', 2),
};
