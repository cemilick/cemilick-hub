// Studio: membuat video lewat skill Claude Code (rani-reno-video, explain-video, dll.)
// dari Render Hub. Tiap "proyek" = satu sesi Claude (claude -p --session-id / --resume)
// yang berjalan di folder proyek FBPRO di server, dengan riwayat chat tersimpan di disk.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { startToolProxy } from './toolProxy.js';
import { findCaption } from './caption.js';
import { CLAUDE_BIN, ensureWorkspaceTrusted, killTree, listClaudeInstances, resolveInstanceDir } from './claudeAgent.js';

// Tampilan untuk skill yang dikenal. Skill lain di .claude/skills tetap muncul dengan tampilan umum.
export const SKILL_UI = {
  'rani-reno-video': {
    label: 'Video Rani & Reno',
    emoji: '💬',
    blurb: 'Obrolan dua karakter: Rani (sains) dan Reno (agama). Kamu merekam/TTS dua file suara.',
    audio: ['rani.wav', 'reno.wav'],
    placeholder: 'mis. Kenapa kita ikut menguap saat melihat orang lain menguap? Bahas dari sisi sains dan agama.',
  },
  'explain-video': {
    label: 'Explainer 3D',
    emoji: '🔬',
    blurb: 'Monolog narator dengan diorama 3D pastel: sains di balik benda sehari-hari.',
    audio: ['narasi.wav'],
    placeholder: 'mis. Cara kerja gerbang tol otomatis, dari kartu sampai palang terbuka.',
  },
  'horror-lantern': {
    label: 'Film Horor Paper-cut',
    emoji: '🏮',
    blurb: 'Cerita horor ±2 menit bergaya lampu kertas berlapis, lengkap dengan jump scare.',
    audio: ['narasi.wav'],
    placeholder: 'mis. Pamali bersiul malam hari di rumah nenek, berakhir dengan twist.',
  },
  'pixel-series': {
    label: 'Series Pixel RPG',
    emoji: '🕹️',
    blurb: 'Cerita bersambung gaya game 16-bit; satu episode ±2 menit.',
    audio: ['narasi.wav'],
    placeholder: 'mis. Series baru: 100 orang terdampar di pulau tanpa aturan. Atau: lanjutkan episode berikutnya dari series <nama>.',
  },
  'zach-d-films': {
    label: '3D "What If" Short',
    emoji: '🧊',
    blurb: 'Explainer kartun 3D bergaya "bagaimana jika", caption 1-3 kata.',
    audio: ['vo.wav'],
    placeholder: 'mis. Bisakah payung menahan meteor sebesar bola tenis?',
  },
};
const SKILL_ORDER = Object.keys(SKILL_UI);

// Folder yang boleh dibaca lewat Hub (relatif ke root proyek).
const FILE_ROOTS = ['contents', 'series', 'topics', 'briefs', 'inbox'];
const FILE_RE = new RegExp(
  `(?:^|[\\s\`'"(])((?:${FILE_ROOTS.join('|')})/[^\\s\`'"()<>*]+?\\.(?:mp4|mov|webm|png|jpe?g|webp|gif|txt|md|json|srt|wav|mp3|m4a))(?=$|[\\s\`'"),.:;])`,
  'gi',
);
const AUDIO_EXT = new Set(['.wav', '.mp3', '.m4a', '.flac', '.ogg']);
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ALLOWED_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Skill', 'Task', 'Agent', 'TodoWrite', 'WebSearch', 'WebFetch'];
const DISALLOWED_TOOLS = ['AskUserQuestion'];

const SYSTEM_PROMPT = `Kamu dijalankan oleh "Studio" di Render Hub (web), di server Linux. User hanya melihat chat ini: tidak bisa membuka terminal, tidak melihat output tool, dan tidak bisa menjawab dialog pilihan.
- Ikuti alur skill yang diminta, termasuk gerbang kerasnya (berhenti menunggu audio atau persetujuan bila skill memintanya).
- Bila perlu keputusan user (pilih opsi cerita/hook, setujui naskah, revisi), tulis pilihannya bernomor di balasan lalu BERHENTI. User menjawab di pesan berikutnya.
- Saat menunggu audio: sebutkan nama file .wav yang dibutuhkan dan tunjukkan teks yang harus dibacakan. User mengunggah audio lewat tombol lampiran; path-nya (folder inbox/) disebut di pesannya.
- Sebut setiap file hasil dengan path relatif dari root proyek di dalam backtick, misalnya \`contents/<slug>/naskah/narasi.txt\` atau \`contents/<slug>/video/<slug>-preview.mp4\`, supaya Hub bisa menampilkan dan memutarnya.
- Caption WAJIB sudah ada sebelum render preview: \`contents/<slug>/caption.txt\` (judul/hook, isi singkat, ajakan komentar, hashtag). Skrip skill membuatnya otomatis saat build/import dan render; untuk skill yang tidak punya pembuat caption (mis. zach-d-films) tulis sendiri file itu sesudah audio masuk dan sebelum render preview, lalu sebut path-nya.
- Render final SELALU HD (1080x1920, atau 1920x1080 untuk 16:9). Jangan pernah render 4K (jangan pakai --4k), walaupun dokumen skill menyebut 4K.
- JANGAN menjalankan render final sendiri. Render final HD dijalankan Render Hub (skrip skill / hub:pack) saat user klik tombol "Render final". Tugasmu berhenti di preview yang sudah disetujui; bila user meminta render final lewat chat, minta dia klik tombol "Render final" di atas chat.
- Jangan memakai run_in_background (proses berhenti saat balasanmu selesai). Perintah sampai ±25 menit jalankan biasa dengan timeout Bash yang cukup (maks. 1800000 ms). Render yang lebih lama: jalankan \`nohup <perintah> > contents/<slug>/video/render.log 2>&1 &\`, laporkan bahwa render berjalan, lalu berhenti; user akan menanyakan statusnya (cek log dan file hasil).
- Balas ringkas dalam bahasa Indonesia.`;

/** Environment Claude Code untuk gateway pihak ketiga (dipakai Studio dan `npm run studio:check`). */
export function gatewayEnv(base, gateway, model = '') {
  const env = { ...base };
  // token OAuth/kunci/model lain di environment bot bisa mengalahkan pengaturan gateway
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS']) delete env[k];
  env.ANTHROPIC_BASE_URL = gateway.baseUrl;
  env.ANTHROPIC_API_KEY = gateway.apiKey;
  // alias model (sonnet/opus/haiku) dipakai agent skill -> arahkan ke ID yang dikenal gateway
  const map = {
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: gateway.sonnetModel || model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: gateway.opusModel || model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: gateway.smallModel || '',
    ANTHROPIC_SMALL_FAST_MODEL: gateway.smallModel || '',
  };
  for (const [k, v] of Object.entries(map)) if (v) env[k] = v;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  // header anthropic-beta eksperimental sering membuat gateway menolak request atau membuang daftar tool
  if (!gateway.betas) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = '1';
  return env;
}

export class StudioError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
  }
  return out;
}

/** Daftar skill dari <root>/.claude/skills/<id>/SKILL.md */
// Skill yang hasilnya bisa dirender final oleh Render Hub (format zip 'explain', lihat bundle.js)
export const HUB_SKILLS = new Set(['explain-video']);

export function readSkills(root) {
  const dir = join(root, '.claude', 'skills');
  if (!existsSync(dir)) return [];
  const skills = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const file = join(dir, d.name, 'SKILL.md');
    if (!existsSync(file)) continue;
    const fm = frontmatter(readFileSync(file, 'utf8'));
    const ui = SKILL_UI[d.name] ?? {};
    const description = (fm.description || '').replace(/&gt;/g, '>').replace(/&lt;/g, '<');
    skills.push({
      id: d.name,
      name: fm.name || d.name,
      label: ui.label || d.name,
      emoji: ui.emoji || '✨',
      blurb: ui.blurb || (description.length > 160 ? `${description.slice(0, 157)}…` : description),
      description: description.slice(0, 600),
      audio: ui.audio || ['narasi.wav'],
      placeholder: ui.placeholder || 'Tulis ide videonya…',
    });
  }
  const rank = (id) => (SKILL_ORDER.includes(id) ? SKILL_ORDER.indexOf(id) : 99);
  return skills.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

/** Path relatif yang aman di dalam root proyek, atau null. */
export function safeProjectPath(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!FILE_ROOTS.some((r) => norm.startsWith(`${r}/`))) return null;
  if (norm.split('/').some((seg) => seg === '..' || seg === '')) return null;
  const base = resolve(root);
  const full = resolve(base, norm);
  if (!full.startsWith(base + sep)) return null;
  return full;
}

/** Path file hasil yang disebut di teks (contents/..., series/..., dll.) */
export function mentionedPaths(text) {
  const out = new Set();
  for (const m of String(text ?? '').matchAll(FILE_RE)) out.add(m[1].replace(/[.,]+$/, ''));
  return [...out];
}

function oneLine(s, n = 140) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export function summarizeTool(name, input = {}, root = '') {
  const rel = (p) => {
    if (!p) return '';
    const r = root ? relative(root, p) : p;
    return (r && !r.startsWith('..') ? r : p).replace(/\\/g, '/');
  };
  switch (name) {
    case 'Bash':
      return `Menjalankan: ${oneLine(input.description || input.command)}`;
    case 'Read':
      return `Membaca ${rel(input.file_path)}`;
    case 'Write':
      return `Menulis ${rel(input.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
      return `Mengubah ${rel(input.file_path)}`;
    case 'Glob':
    case 'Grep':
      return `Mencari ${oneLine(input.pattern, 80)}`;
    case 'Skill':
      return `Memuat skill ${input.skill || input.command || input.name || ''}`.trim();
    case 'Task':
    case 'Agent':
      return `Agen ${input.subagent_type || ''}: ${oneLine(input.description || input.prompt, 100)}`;
    case 'WebSearch':
      return `Mencari di web: ${oneLine(input.query, 100)}`;
    case 'WebFetch':
      return `Membuka ${oneLine(input.url, 100)}`;
    case 'TodoWrite':
      return 'Memperbarui daftar langkah';
    default:
      return name;
  }
}

/**
 * opts: { root, dataDir, instance, model, maxRunning, timeoutMs, onFinish(session, info), spawn, claudeBin }
 */
/**
 * Cadangan harian riwayat Studio: salin semua <id>.json ke <backupDir>/<YYYY-MM-DD>/ (sekali per hari),
 * simpan `keep` hari terakhir. Tidak pernah menyentuh file aslinya.
 */
export function backupSessions(dataDir, backupDir, keep = 14) {
  try {
    if (!existsSync(dataDir)) return null;
    const files = readdirSync(dataDir).filter((f) => f.endsWith('.json'));
    if (!files.length) return null;
    const day = new Date().toISOString().slice(0, 10);
    const target = join(backupDir, day);
    if (!existsSync(target)) {
      mkdirSync(target, { recursive: true });
      for (const f of files) copyFileSync(join(dataDir, f), join(target, f));
    }
    const days = readdirSync(backupDir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    for (const d of days.slice(0, Math.max(0, days.length - keep))) rmSync(join(backupDir, d), { recursive: true, force: true });
    return target;
  } catch (err) {
    console.error('[studio] backup riwayat gagal:', err.message);
    return null;
  }
}

export function createStudio(opts) {
  const root = resolve(opts.root);
  const dataDir = resolve(opts.dataDir);
  const spawn = opts.spawn || nodeSpawn;
  const claudeBin = opts.claudeBin || CLAUDE_BIN;
  const maxRunning = opts.maxRunning ?? 2;
  const timeoutMs = opts.timeoutMs ?? 90 * 60_000;
  const instancesFn = opts.instances || listClaudeInstances;
  const instanceDirFn = opts.instanceDir || resolveInstanceDir;
  mkdirSync(dataDir, { recursive: true });

  const sessions = new Map();
  const running = new Map(); // id -> { child, stopped }
  const saveTimers = new Map();

  const fileOf = (id) => join(dataDir, `${id}.json`);
  function saveNow(s) {
    clearTimeout(saveTimers.get(s.id));
    saveTimers.delete(s.id);
    const tmp = `${fileOf(s.id)}.tmp`;
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, fileOf(s.id));
  }
  function saveSoon(s) {
    if (saveTimers.has(s.id)) return;
    saveTimers.set(s.id, setTimeout(() => saveNow(s), 400));
  }

  // Gateway API (mis. ANTHROPIC_BASE_URL pihak ketiga). Kosong = langganan Claude di ~/claude-instances.
  const gateway = opts.gateway?.baseUrl && opts.gateway?.apiKey ? opts.gateway : null;
  const GATEWAY_ID = 'gateway';
  const gatewayDir = join(dataDir, 'claude-config'); // config Claude Code untuk proyek baru tanpa akun langganan
  // gateway tanpa tool use native: Claude Code -> proxy penerjemah lokal -> gateway
  const proxy = gateway && gateway.tools !== 'native'
    ? startToolProxy({ baseUrl: gateway.baseUrl, apiKey: gateway.apiKey, log: (t) => console.log(`[studio-proxy] ${t}`), fetchImpl: opts.fetch })
    : null;
  proxy?.ready.catch((err) => console.error('[studio-proxy] gagal start:', err.message));

  backupSessions(dataDir, opts.backupDir || join(dataDir, '..', 'studio-backups'), opts.backupKeep ?? 14);

  // muat sesi lama; yang tadinya berjalan berarti terputus karena Hub restart
  for (const f of readdirSync(dataDir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const s = JSON.parse(readFileSync(join(dataDir, f), 'utf8'));
      if (!ID_RE.test(s.id)) continue;
      if (s.status === 'running') {
        s.status = 'error';
        s.error = 'Terputus karena Render Hub restart';
        pushMsg(s, { role: 'system', text: 'Render Hub restart saat Claude bekerja. Kirim "lanjutkan" untuk meneruskan dari langkah terakhir.' });
        saveNow(s);
      }
      sessions.set(s.id, s);
    } catch (err) {
      console.error(`[studio] gagal memuat ${f}:`, err.message);
    }
  }

  function pushMsg(s, msg) {
    s.seq = (s.seq || 0) + 1;
    const m = { id: s.seq, at: Date.now(), ...msg };
    s.messages.push(m);
    if (s.messages.length > 3000) s.messages.splice(0, s.messages.length - 3000);
    s.updatedAt = m.at;
    return m;
  }

  function skills() {
    return readSkills(root);
  }

  /**
   * Pilihan "mesin" proyek: akun langganan Claude (~/claude-instances) dan/atau gateway (satu akun virtual).
   * Default: STUDIO_INSTANCE bila ada di daftar, lain gateway (bila diisi), lain akun pertama.
   */
  function instances() {
    const real = instancesFn();
    const list = gateway ? [GATEWAY_ID, ...real] : real;
    const def = opts.instance && list.includes(opts.instance) ? opts.instance : list[0] || '';
    return { list, default: def };
  }
  /** Sesi ini dijalankan lewat gateway? (sesi berakun langganan selalu memakai Claude asli) */
  const viaGateway = (s) => Boolean(gateway) && s.instanceId === GATEWAY_ID;

  /** Info provider untuk UI; API key TIDAK pernah dikirim. */
  function provider() {
    if (!gateway) return { mode: 'subscription' };
    let host = gateway.baseUrl;
    try { host = new URL(gateway.baseUrl).host; } catch { /* biarkan apa adanya */ }
    return { mode: 'gateway', host, model: opts.model || null, tools: proxy ? 'xml' : 'native' };
  }

  /** Folder config Claude Code untuk sesi ini. Sesi lama tetap memakai folder akunnya agar --resume menemukan transkripnya. */
  function configDirFor(s) {
    if (s.instanceId !== GATEWAY_ID) return instanceDirFn(s.instanceId);
    if (!gateway) return null;
    mkdirSync(gatewayDir, { recursive: true });
    return gatewayDir;
  }
  const dirForInstance = (instanceId) => configDirFor({ instanceId });

  function envFor(s) {
    if (!viaGateway(s)) return { ...process.env };
    // mode xml: Claude Code hanya kenal proxy lokal + token lokal; kunci gateway asli tidak masuk ke proses Claude
    if (proxy) return gatewayEnv(process.env, { ...gateway, baseUrl: proxy.url(), apiKey: proxy.token }, opts.model);
    return gatewayEnv(process.env, gateway, opts.model);
  }

  function summary(s) {
    const lastText = [...s.messages].reverse().find((m) => m.role === 'assistant' || m.role === 'user');
    return {
      id: s.id,
      skill: s.skill,
      title: s.title,
      status: s.status,
      error: s.error || null,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      instanceId: s.instanceId,
      provider: s.provider || null,
      preview: lastText ? oneLine(lastText.text, 160) : '',
      fileCount: s.files.length,
    };
  }

  // slug proyek = folder contents/<slug>/ yang paling sering disebut di berkas hasil
  function slugOf(s) {
    const count = new Map();
    for (const f of s.files) {
      const m = /^contents\/([a-z0-9][a-z0-9-]{0,80})\//.exec(f.path);
      if (m) count.set(m[1], (count.get(m[1]) || 0) + 1);
    }
    return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  }

  function finalInfo(s) {
    const slug = slugOf(s);
    return {
      slug,
      hub: HUB_SKILLS.has(s.skill), // skill yang bisa dirender oleh Render Hub
      preview: s.files.some((f) => !f.missing && /-preview\.mp4$/i.test(f.path)),
      caption: slug ? findCaption(root, slug)?.file || null : null,
      jobId: s.finalJobId || null,
    };
  }

  function view(s) {
    return { ...summary(s), idea: s.idea, messages: s.messages, files: s.files, runStartedAt: s.runStartedAt || null, costUsd: s.costUsd || 0, final: finalInfo(s) };
  }

  function getOr404(id) {
    const s = ID_RE.test(id) ? sessions.get(id) : null;
    if (!s) throw new StudioError(404, 'Proyek tidak ditemukan');
    return s;
  }

  function refreshFiles(s, texts) {
    const known = new Map(s.files.map((f) => [f.path, f]));
    const found = [];
    for (const p of texts.flatMap(mentionedPaths)) {
      const full = safeProjectPath(root, p);
      if (!full || !existsSync(full)) continue;
      const st = statSync(full);
      if (!st.isFile()) continue;
      const entry = { path: p, size: st.size, mtime: st.mtimeMs };
      known.set(p, entry);
      found.push(p);
    }
    // perbarui ukuran file lama juga (render bisa menimpa file yang sama)
    for (const [p, f] of known) {
      const full = safeProjectPath(root, p);
      if (full && existsSync(full)) {
        const st = statSync(full);
        f.size = st.size;
        f.mtime = st.mtimeMs;
        f.missing = false;
      } else f.missing = true;
    }
    s.files = [...known.values()].sort((a, b) => b.mtime - a.mtime);
    return found;
  }

  function buildPrompt(s, text, attachments) {
    const parts = [];
    if (!s.started) {
      parts.push(`Gunakan skill \`${s.skill}\` (baca dan ikuti .claude/skills/${s.skill}/SKILL.md) untuk permintaan ini.`);
      parts.push(`Ide dari user:\n${s.idea}`);
      if (text && text !== s.idea) parts.push(text);
    } else {
      parts.push(text || 'Lanjutkan.');
    }
    if (attachments.length) {
      parts.push(`File audio yang diunggah user (path relatif dari root proyek):\n${attachments.map((a) => `- ${a}`).join('\n')}`);
    }
    return parts.join('\n\n');
  }

  function run(s, prompt) {
    if (running.has(s.id)) throw new StudioError(409, 'Claude masih mengerjakan proyek ini');
    if (running.size >= maxRunning) throw new StudioError(429, `Sudah ada ${running.size} proyek yang sedang dikerjakan. Tunggu salah satunya selesai.`);
    const configDir = configDirFor(s);
    if (!configDir) throw new StudioError(409, `Instance Claude '${s.instanceId}' tidak ditemukan di server`);
    if (!existsSync(join(root, '.claude', 'skills', s.skill))) throw new StudioError(409, `Skill '${s.skill}' tidak ada di ${root}`);
    if (!opts.spawn) ensureWorkspaceTrusted(configDir, root);
    if (viaGateway(s) && proxy && !proxy.url()) throw new StudioError(503, 'Proxy gateway belum siap, coba lagi sebentar');

    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'acceptEdits',
      '--allowedTools', ALLOWED_TOOLS.join(','),
      '--disallowedTools', DISALLOWED_TOOLS.join(','),
      '--append-system-prompt', SYSTEM_PROMPT,
      ...(s.started ? ['--resume', s.id] : ['--session-id', s.id]),
      // mode gateway: model diatur lewat ANTHROPIC_MODEL (alias tidak boleh lolos ke gateway)
      ...(opts.model && !gateway ? ['--model', opts.model] : []), // STUDIO_MODEL = ID model gateway; akun langganan memakai default Claude Code
    ];
    const child = spawn(claudeBin, args, {
      cwd: root,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...envFor(s),
        CLAUDE_CONFIG_DIR: configDir,
        BASH_DEFAULT_TIMEOUT_MS: '600000',
        BASH_MAX_TIMEOUT_MS: '1800000',
      },
    });
    const ctl = { child, stopped: false, timedOut: false };
    running.set(s.id, ctl);
    s.status = 'running';
    s.error = null;
    s.runStartedAt = Date.now();
    s.provider = viaGateway(s) ? provider().host : 'langganan';
    saveNow(s);

    const startedAt = Date.now();
    const runTexts = [];
    const toolMsgs = new Map();
    let current = null; // pesan asisten yang sedang disambung
    let resultErr = null;
    let gotText = false;
    let toolCalls = 0;
    let initTools = null;
    let initModel = '';
    let stderr = '';
    let buf = '';

    const handle = (e) => {
      if (e.type === 'system' && e.subtype === 'init') {
        initTools = Array.isArray(e.tools) ? e.tools : null;
        initModel = e.model || '';
        if (!s.started) {
          s.started = true;
        }
        return;
      }
      if (e.type === 'system' && e.subtype === 'informational' && e.content) {
        pushMsg(s, { role: 'system', text: oneLine(e.content, 600) });
        current = null;
        return;
      }
      if (e.type === 'assistant' && e.message?.content) {
        const sub = Boolean(e.parent_tool_use_id);
        for (const c of e.message.content) {
          if (c.type === 'text' && c.text?.trim() && !sub) {
            gotText = true;
            runTexts.push(c.text);
            if (current) current.text += `\n\n${c.text}`;
            else current = pushMsg(s, { role: 'assistant', text: c.text });
          } else if (c.type === 'tool_use') {
            toolCalls += 1;
            const m = pushMsg(s, { role: 'tool', text: `${sub ? '↳ ' : ''}${summarizeTool(c.name, c.input, root)}`, tool: c.name });
            toolMsgs.set(c.id, m);
            current = null;
          }
        }
        return;
      }
      if (e.type === 'user' && Array.isArray(e.message?.content)) {
        for (const c of e.message.content) {
          if (c?.type !== 'tool_result' || !c.is_error) continue;
          const m = toolMsgs.get(c.tool_use_id);
          const detail = Array.isArray(c.content) ? c.content.map((x) => x.text || '').join(' ') : c.content;
          if (m) m.error = oneLine(detail, 300);
        }
        return;
      }
      if (e.type === 'result') {
        if (typeof e.total_cost_usd === 'number') s.costUsd = (s.costUsd || 0) + e.total_cost_usd;
        if (e.is_error || (e.subtype && e.subtype !== 'success')) resultErr = oneLine(e.result || e.subtype, 500);
        else if (!gotText && e.result?.trim()) {
          runTexts.push(e.result);
          pushMsg(s, { role: 'assistant', text: e.result });
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          handle(JSON.parse(line));
        } catch {
          /* baris bukan JSON (log CLI) */
        }
      }
      saveSoon(s);
    });
    child.stderr.on('data', (c) => {
      stderr = (stderr + c.toString()).slice(-4000);
    });

    const timer = setTimeout(() => {
      ctl.timedOut = true;
      killTree(child.pid);
    }, timeoutMs);

    let finished = false;
    const finish = (code, spawnErr) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      running.delete(s.id);
      if (buf.trim()) {
        try {
          handle(JSON.parse(buf.trim()));
        } catch { /* sisa bukan JSON */ }
      }
      let error = null;
      if (ctl.stopped) {
        pushMsg(s, { role: 'system', text: 'Dihentikan. Kirim pesan untuk melanjutkan atau merevisi.' });
      } else if (ctl.timedOut) {
        error = `Melewati batas waktu ${Math.round(timeoutMs / 60000)} menit`;
      } else if (spawnErr) {
        error = spawnErr.code === 'ENOENT' ? `Perintah '${claudeBin}' tidak ditemukan di server` : spawnErr.message;
      } else if (resultErr) {
        error = resultErr;
      } else if (code !== 0) {
        error = oneLine(stderr, 500) || `Claude berhenti dengan kode ${code}`;
      }
      if (error) pushMsg(s, { role: 'system', text: `⚠️ ${error}`, error: true });
      // gateway yang membuang tool: Claude hanya menjawab teks tanpa menjalankan apa pun
      if (viaGateway(s) && !error && !ctl.stopped && toolCalls === 0 && !s.toolWarned) {
        const noTools = initTools && !initTools.includes('Bash') ? ' Claude Code tidak memuat tool Bash.' : '';
        pushMsg(s, {
          role: 'system',
          text: `ℹ️ Balasan ini tidak menjalankan tool apa pun (model ${initModel || '?'} via ${provider().host}).${noTools} Bila Claude seharusnya membuat file/menjalankan skrip, cek gateway dengan \`npm run studio:check\` di server.`,
        });
        s.toolWarned = true;
      }
      if (toolCalls) s.toolWarned = false;
      s.status = error ? 'error' : 'idle';
      s.error = error;
      s.runStartedAt = null;
      const newFiles = refreshFiles(s, runTexts);
      saveNow(s);
      opts.onFinish?.(s, { ok: !error && !ctl.stopped, stopped: ctl.stopped, durationMs: Date.now() - startedAt, newFiles, error });
    };
    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));

    child.stdin.on('error', () => { /* proses sudah mati */ });
    child.stdin.end(prompt);
  }

  function create({ skill, idea, instanceId }) {
    const ideaText = String(idea ?? '').trim();
    if (!ideaText) throw new StudioError(400, 'Ide tidak boleh kosong');
    if (ideaText.length > 8000) throw new StudioError(400, 'Ide terlalu panjang (maks. 8000 karakter)');
    if (!skills().some((k) => k.id === skill)) throw new StudioError(400, `Skill '${skill}' tidak dikenal`);
    const inst = instances();
    const chosen = instanceId || inst.default;
    if (!chosen || !inst.list.includes(chosen)) {
      throw new StudioError(409, 'Belum ada instance Claude di server (~/claude-instances) dan gateway (STUDIO_BASE_URL + STUDIO_API_KEY) belum diisi');
    }
    const now = Date.now();
    const s = {
      id: randomUUID(),
      skill,
      idea: ideaText,
      title: oneLine(ideaText.split('\n')[0], 70),
      instanceId: chosen,
      started: false,
      status: 'idle',
      error: null,
      createdAt: now,
      updatedAt: now,
      messages: [],
      files: [],
      seq: 0,
      costUsd: 0,
    };
    pushMsg(s, { role: 'user', text: ideaText });
    sessions.set(s.id, s);
    try {
      run(s, buildPrompt(s, '', []));
    } catch (err) {
      pushMsg(s, { role: 'system', text: `⚠️ ${err.message}`, error: true });
      s.status = 'error';
      s.error = err.message;
      saveNow(s);
    }
    return view(s);
  }

  function send(id, { text, attachments } = {}) {
    const s = getOr404(id);
    const msg = String(text ?? '').trim();
    const files = (Array.isArray(attachments) ? attachments : []).map(String).filter((a) => {
      const full = safeProjectPath(root, a);
      return full && a.startsWith(`inbox/${id}/`) && existsSync(full);
    });
    if (!msg && !files.length) throw new StudioError(400, 'Pesan kosong');
    if (msg.length > 8000) throw new StudioError(400, 'Pesan terlalu panjang (maks. 8000 karakter)');
    if (running.has(id)) throw new StudioError(409, 'Claude masih mengerjakan proyek ini. Tunggu atau klik Hentikan.');
    const text2 = msg || 'Ini audionya. Lanjutkan.';
    pushMsg(s, { role: 'user', text: text2, attachments: files });
    run(s, buildPrompt(s, text2, files));
    return view(s);
  }

  /** Cari transkrip Claude Code sesi ini (projects/<cwd>/<id>.jsonl + folder subagent) di sebuah folder config. */
  function transcriptOf(configDir, id) {
    const base = join(configDir, 'projects');
    if (!existsSync(base)) return null;
    for (const d of readdirSync(base)) {
      if (existsSync(join(base, d, `${id}.jsonl`))) return { project: d, file: join(base, d, `${id}.jsonl`), dir: join(base, d, id) };
    }
    return null;
  }

  /**
   * Pindahkan proyek ke mesin lain (mis. dari gateway ke akun Claude asli) tanpa kehilangan riwayat:
   * transkrip Claude Code disalin ke folder config tujuan agar --resume tetap melanjutkan percakapan.
   */
  function switchEngine(id, instanceId) {
    const s = getOr404(id);
    if (running.has(id)) throw new StudioError(409, 'Claude masih bekerja. Hentikan dulu atau tunggu selesai.');
    if (!instances().list.includes(instanceId)) throw new StudioError(400, `Mesin '${instanceId}' tidak tersedia di server`);
    if (s.instanceId === instanceId) return view(s);
    const from = configDirFor(s);
    const to = dirForInstance(instanceId);
    if (!to) throw new StudioError(409, `Folder akun '${instanceId}' tidak ditemukan`);
    let carried = !s.started;
    const t = from && transcriptOf(from, id);
    if (t) {
      const dest = join(to, 'projects', t.project);
      mkdirSync(dest, { recursive: true });
      copyFileSync(t.file, join(dest, `${id}.jsonl`));
      if (existsSync(t.dir)) cpSync(t.dir, join(dest, id), { recursive: true });
      carried = true;
    }
    if (!carried) s.started = false; // transkrip tidak ada: mulai sesi Claude baru, file proyek tetap
    if (!opts.spawn) ensureWorkspaceTrusted(to, root);
    const label = (i) => (i === GATEWAY_ID ? `gateway ${provider().host || ''}`.trim() : `akun Claude ${i}`);
    pushMsg(s, {
      role: 'system',
      text: `🔁 Mesin proyek diganti: ${label(s.instanceId)} → ${label(instanceId)}. ${carried ? 'Riwayat percakapan ikut dipindah.' : 'Riwayat percakapan lama tidak ditemukan; Claude mulai dari file proyek yang ada.'} Kirim "lanjutkan" untuk meneruskan.`,
    });
    s.instanceId = instanceId;
    s.provider = viaGateway(s) ? provider().host : 'langganan';
    s.toolWarned = false;
    saveNow(s);
    return view(s);
  }

  function stop(id) {
    getOr404(id);
    const ctl = running.get(id);
    if (!ctl) throw new StudioError(409, 'Tidak ada proses yang berjalan');
    ctl.stopped = true;
    killTree(ctl.child.pid);
    return true;
  }

  function remove(id) {
    const s = getOr404(id);
    if (running.has(id)) throw new StudioError(409, 'Hentikan dulu proses yang berjalan');
    sessions.delete(id);
    rmSync(fileOf(id), { force: true });
    rmSync(join(root, 'inbox', id), { recursive: true, force: true });
    return s.id;
  }

  async function saveUpload(id, rawName, stream, limitBytes) {
    getOr404(id);
    const name = String(rawName ?? '').split(/[\\/]/).pop().replace(/[^\w.-]+/g, '_').slice(0, 80);
    if (!name || name.startsWith('.')) throw new StudioError(400, 'Nama file tidak valid');
    if (!AUDIO_EXT.has(extname(name).toLowerCase())) throw new StudioError(400, 'Hanya file audio (.wav, .mp3, .m4a, .flac, .ogg)');
    const dir = join(root, 'inbox', id);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, name);
    const tmp = `${target}.part`;
    let size = 0;
    try {
      await pipeline(
        stream,
        async function* (src) {
          for await (const c of src) {
            size += c.length;
            if (size > limitBytes) throw new StudioError(413, `File maksimal ${Math.round(limitBytes / 1048576)} MB`);
            yield c;
          }
        },
        createWriteStream(tmp),
      );
      if (!size) throw new StudioError(400, 'File kosong');
      renameSync(tmp, target);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    return { path: `inbox/${id}/${name}`, name, size };
  }

  /** Catat job Render Final Video milik proyek ini (dipanggil server). */
  function markFinal(id, { jobId, text }) {
    const s = getOr404(id);
    s.finalJobId = jobId;
    s.finalJobs = [...new Set([...(s.finalJobs || []), jobId])];
    if (text) pushMsg(s, { role: 'system', text });
    saveNow(s);
    return view(s);
  }

  /** Pesan sistem dari Hub ke chat proyek. */
  function note(id, text, error = false) {
    const s = sessions.get(id);
    if (!s) return;
    pushMsg(s, { role: 'system', text, ...(error ? { error: true } : {}) });
    saveNow(s);
  }

  function findByJob(jobId) {
    for (const s of sessions.values()) if (s.finalJobId === jobId || s.finalJobs?.includes(jobId)) return s.id;
    return null;
  }

  function resolveFile(rel) {
    const full = safeProjectPath(root, rel);
    if (!full || !existsSync(full) || !statSync(full).isFile()) throw new StudioError(404, 'File tidak ditemukan');
    return full;
  }

  return {
    root,
    skills,
    instances,
    provider,
    list: () => [...sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(summary),
    get: (id) => view(getOr404(id)),
    create,
    send,
    stop,
    switchEngine,
    remove,
    saveUpload,
    resolveFile,
    markFinal,
    note,
    findByJob,
    finalInfo: (id) => finalInfo(getOr404(id)),
    isRunning: (id) => running.has(id),
    stopAll() {
      for (const ctl of running.values()) {
        ctl.stopped = true;
        killTree(ctl.child.pid);
      }
      proxy?.close();
    },
    /** Selesai saat proxy gateway (mode xml) siap; langsung selesai bila tidak ada proxy. */
    ready: () => proxy?.ready ?? Promise.resolve(null),
  };
}
