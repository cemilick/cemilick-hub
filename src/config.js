import { homedir } from 'node:os';
import { join } from 'node:path';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Env ${name} wajib diisi (lihat .env.example)`);
  return value;
}

function number(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Env ${name} harus angka positif`);
  return value;
}

const publishTime = process.env.PUBLISH_TIME?.trim() || '19:00';
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(publishTime)) {
  throw new Error('Env PUBLISH_TIME harus berformat HH:MM, contoh 19:00');
}

export const config = {
  telegram: {
    token: required('TELEGRAM_BOT_TOKEN'),
    allowedChatIds: (process.env.ALLOWED_CHAT_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },
  groq: {
    apiKey: required('GROQ_API_KEY'),
    model: process.env.GROQ_MODEL?.trim() || 'openai/gpt-oss-120b',
    historyLimit: number('GROQ_HISTORY_LIMIT', 20),
    systemPrompt:
      process.env.GROQ_SYSTEM_PROMPT?.trim() ||
      'Kamu adalah asisten yang ramah dan membantu. Jawab dalam bahasa Indonesia secara ringkas kecuali diminta lain.',
  },
  facebook: {
    pageId: process.env.FB_PAGE_ID?.trim() || '',
    pageToken: process.env.FB_PAGE_ACCESS_TOKEN?.trim() || '',
    graphVersion: process.env.FB_GRAPH_VERSION?.trim() || 'v24.0',
  },
  google: {
    serviceAccountFile: process.env.GOOGLE_SERVICE_ACCOUNT_FILE?.trim() || '',
    // OAuth akun Google sendiri (npm run google:login) untuk arsip video ke Drive.
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() || '',
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() || '',
    refreshToken: process.env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim() || '',
    archiveFolderName: process.env.DRIVE_ARCHIVE_FOLDER?.trim() || 'Cemilick Render Archive',
  },
  hub: {
    enabled: (process.env.HUB_ENABLED ?? 'true').trim() !== 'false',
    host: process.env.HUB_HOST?.trim() || '127.0.0.1',
    port: number('HUB_PORT', 8080),
    dir: process.env.HUB_DIR?.trim() || './data/hub',
    // Cookie Secure: wajib true di belakang Cloudflare (https). false hanya untuk tes http lokal.
    secureCookie: (process.env.HUB_SECURE_COOKIE ?? 'true').trim() !== 'false',
    // Percayai header CF-Connecting-IP (hanya bila port hub tidak terbuka selain lewat tunnel).
    trustCloudflare: (process.env.HUB_TRUST_CLOUDFLARE ?? 'true').trim() !== 'false',
    sessionDays: number('HUB_SESSION_DAYS', 7),
    maxUploadMb: number('HUB_MAX_UPLOAD_MB', 300),
    archiveAfterDays: number('ARCHIVE_AFTER_DAYS', 3),
    // Render: x264 (CPU, aman) atau vaapi (encoder hardware Intel, perlu /dev/dri).
    encoder: process.env.RENDER_ENCODER?.trim() || 'x264',
    // gpu = WebGL lewat iGPU; swiftshader = WebGL lewat CPU (lambat, cadangan).
    gl: process.env.RENDER_GL?.trim() || 'gpu',
    ffmpeg: process.env.FFMPEG_PATH?.trim() || 'ffmpeg',
    ffprobe: process.env.FFPROBE_PATH?.trim() || 'ffprobe',
    fps: number('RENDER_FPS', 30),
  },
  studio: {
    // Root proyek FBPRO di server (berisi .claude/skills, topics, contents)
    dir: process.env.STUDIO_DIR?.trim() || join(homedir(), 'projects', 'FBPRO'),
    // Nama folder instance di ~/claude-instances; kosong = instance pertama
    instance: process.env.STUDIO_INSTANCE?.trim() || '',
    model: process.env.STUDIO_MODEL?.trim() || '',
    maxRunning: number('STUDIO_MAX_RUNNING', 2),
    timeoutMin: number('STUDIO_TIMEOUT_MIN', 90),
    maxUploadMb: number('STUDIO_MAX_UPLOAD_MB', 300),
    // Gateway API pihak ketiga yang kompatibel Anthropic (opsional). Diisi keduanya = Studio memakai gateway.
    gateway: {
      baseUrl: process.env.STUDIO_BASE_URL?.trim().replace(/\/+$/, '') || '',
      apiKey: process.env.STUDIO_API_KEY?.trim() || '',
      smallModel: process.env.STUDIO_SMALL_MODEL?.trim() || '',
      // ID model gateway untuk alias "sonnet"/"opus" (dipakai agent skill: model: sonnet). Kosong = STUDIO_MODEL.
      sonnetModel: process.env.STUDIO_SONNET_MODEL?.trim() || '',
      opusModel: process.env.STUDIO_OPUS_MODEL?.trim() || '',
      // Header beta eksperimental Claude Code sering ditolak/dibuang gateway pihak ketiga -> tool hilang. Default: dimatikan.
      betas: /^(1|true|yes|on)$/i.test(process.env.STUDIO_GATEWAY_BETAS?.trim() || ''),
      // xml   : gateway tanpa tool use native (mis. claudespro). Proxy lokal menerjemahkan <invoke> <-> tool_use;
      //         gateway yang berpikir, Claude Code di server yang menjalankan tool.
      // native: gateway mendukung tool use Anthropic secara langsung.
      tools: process.env.STUDIO_GATEWAY_TOOLS?.trim().toLowerCase() === 'native' ? 'native' : 'xml',
    },
  },
  schedule: {
    timezone: process.env.TZ_NAME?.trim() || 'Asia/Jakarta',
    publishTime,
    checkIntervalMinutes: number('CHECK_INTERVAL_MINUTES', 5),
    maxAttempts: number('MAX_ATTEMPTS', 3),
  },
  paths: {
    db: process.env.DB_PATH?.trim() || './data/bot.db',
    tmp: process.env.TMP_DIR?.trim() || './tmp',
  },
};
