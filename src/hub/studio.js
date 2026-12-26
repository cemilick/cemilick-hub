// Studio: membuat video lewat skill Claude Code (rani-reno-video, explain-video, dll.)
// dari Render Hub. Tiap "proyek" = satu sesi Claude (claude -p --session-id / --resume)
// yang berjalan di folder proyek FBPRO di server, dengan riwayat chat tersimpan di disk.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { findCaption } from './caption.js';
import { MODEL_RE, OPENCODE_ID, exportOpencodeSession, listOpencodeModels, sessionSteps, normalizeOpencodeTool, opencodeArgs, opencodeConfig, syncOpencodeAgents } from './opencode.js';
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

// Tambahan khusus mesin opencode (nama tool dan agen berbeda dari Claude Code).
const OPENCODE_RULES = `
- Dokumen skill menyebut tool Claude Code (Agent/Task, Bash, Read, Edit...). Padanannya di sini: tool subagent/task, shell, read, edit, write, glob, grep, skill.
- Agen skill (mis. horror-producer, explain-writer) tersedia sebagai subagent dengan nama yang sama. Bila subagent tidak bisa dipanggil, baca .claude/agents/<nama>.md lalu kerjakan instruksinya sendiri.
- Kerjakan tugas sampai selesai dengan memanggil tool; jangan berhenti hanya untuk mengumumkan rencana atau langkah berikutnya.`;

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

  // Mesin utama: opencode (satu "akun" virtual). Akun Claude Code di ~/claude-instances = cadangan.
  const oc = opts.opencode?.enabled
    ? { bin: opts.opencode.bin || 'opencode', model: opts.opencode.model || '', exportSession: opts.opencode.exportSession }
    : null;
  const ocRules = join(dataDir, 'opencode-rules.md');
  if (oc) {
    writeFileSync(ocRules, `# Aturan Studio (Render Hub)\n\n${SYSTEM_PROMPT}\n${OPENCODE_RULES}\n`);
    try {
      const agents = syncOpencodeAgents(root);
      if (agents.length) console.log(`[studio] agen opencode disinkronkan: ${agents.join(', ')}`);
    } catch (err) {
      console.error('[studio] sinkron agen opencode gagal:', err.message);
    }
  }
  const isOc = (s) => s.instanceId === OPENCODE_ID;
  const subPollMs = opts.subPollMs ?? 8000; // jeda baca progres subagent opencode

  // daftar model opencode (untuk pilihan model per proyek), diperbarui di latar paling cepat tiap 10 menit
  const listModels = opts.opencode?.listModels || (() => listOpencodeModels(oc.bin));
  let ocModels = [];
  let modelsAt = 0;
  let modelsLoading = null;
  function refreshModels(force = false) {
    if (!oc || modelsLoading || (!force && Date.now() - modelsAt < 10 * 60_000)) return modelsLoading || Promise.resolve(ocModels);
    modelsLoading = Promise.resolve(listModels())
      .then((list) => {
        if (Array.isArray(list) && list.length) ocModels = list;
        modelsAt = Date.now();
        return ocModels;
      })
      .catch((err) => { console.error('[studio] daftar model opencode gagal:', err.message); return ocModels; })
      .finally(() => { modelsLoading = null; });
    return modelsLoading;
  }
  refreshModels();
  /** Model opencode yang dipakai sesi ini. */
  const modelOf = (s) => s.ocModel || oc?.model || '';

  backupSessions(dataDir, opts.backupDir || join(dataDir, '..', 'studio-backups'), opts.backupKeep ?? 14);

  // muat sesi lama; yang tadinya berjalan berarti terputus karena Hub restart
  for (const f of readdirSync(dataDir)) {
    if (!f.endsWith('.json')) continue;
    try {
      const s = JSON.parse(readFileSync(join(dataDir, f), 'utf8'));
      if (!ID_RE.test(s.id)) continue;
      if (s.instanceId === 'gateway') {
        // mesin gateway (claudespro) sudah dihapus: proyek lama pindah ke mesin utama, riwayat chat dibawa sebagai ringkasan
        s.instanceId = instances().default;
        s.handoff = true;
        s.provider = isOc(s) ? 'opencode' : 'langganan';
        pushMsg(s, { role: 'system', text: `🔁 Mesin gateway claudespro sudah dihapus. Proyek ini dipindah ke ${engineLabel(s.instanceId)}; riwayat chat dikirim sebagai ringkasan pada pesan berikutnya.` });
        saveNow(s);
      }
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
   * Pilihan "mesin" proyek: opencode (utama) dan akun langganan Claude di ~/claude-instances (cadangan).
   * Default: STUDIO_INSTANCE bila ada di daftar, lain opencode (bila aktif), lain akun Claude pertama.
   */
  function instances() {
    const real = instancesFn();
    const list = oc ? [OPENCODE_ID, ...real] : real;
    const def = opts.instance && list.includes(opts.instance) ? opts.instance : list[0] || '';
    return { list, default: def };
  }
  function engineLabel(id, model = oc?.model) {
    return id === OPENCODE_ID ? `opencode${model ? ` (${model})` : ''}` : `akun Claude ${id}`;
  }

  /** Info mesin untuk UI. */
  function provider() {
    refreshModels();
    return { mode: oc ? 'opencode' : 'subscription', model: oc?.model || null, ...(oc ? { models: ocModels } : {}) };
  }

  /** Folder config Claude Code untuk sesi berakun Claude. */
  const configDirFor = (s) => (isOc(s) ? null : instanceDirFn(s.instanceId));
  const dirForInstance = (instanceId) => configDirFor({ instanceId });
  /** ID sesi Claude Code (berganti bila proyek kembali dari opencode, agar tidak melanjutkan transkrip yang usang). */
  const claudeSid = (s) => s.claudeSessionId || s.id;

  /** Ringkasan riwayat chat untuk mesin yang baru mengambil alih proyek (tanpa transkrip mesin sebelumnya). */
  function recap(s, latest = '') {
    const lines = [];
    let budget = 24_000;
    let skipped = false;
    for (const m of [...s.messages].reverse()) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const t = String(m.text || '').trim();
      if (!t) continue;
      if (!skipped && m.role === 'user' && t === latest) { skipped = true; continue; } // pesan terbaru dikirim terpisah
      const line = `[${m.role === 'user' ? 'User' : 'Asisten'}] ${t.length > 2000 ? `${t.slice(0, 2000)}…` : t}`;
      if (budget - line.length < 0) break;
      budget -= line.length;
      lines.unshift(line);
    }
    const files = s.files.filter((f) => !f.missing).slice(0, 40).map((f) => `- ${f.path}`);
    return [
      'Proyek ini sudah berjalan di mesin AI lain. Lanjutkan dari kondisi file proyek yang ada; jangan mengulang dari awal.',
      lines.length ? `Riwayat chat sejauh ini (lama → baru):\n${lines.join('\n\n')}` : '',
      files.length ? `File hasil yang sudah ada:\n${files.join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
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
      model: isOc(s) ? modelOf(s) || null : null,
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

  /** Sudah ada percakapan di mesin sesi ini? */
  const engineStarted = (s) => (isOc(s) ? Boolean(s.ocSession) : Boolean(s.started));

  function buildPrompt(s, text, attachments) {
    const parts = [];
    if (!engineStarted(s) || s.handoff) {
      parts.push(`Gunakan skill \`${s.skill}\` (baca dan ikuti .claude/skills/${s.skill}/SKILL.md) untuk permintaan ini.`);
      parts.push(`Ide dari user:\n${s.idea}`);
      if (s.handoff) parts.push(recap(s, text));
      if (text && text !== s.idea) parts.push(s.handoff ? `Pesan terbaru user:\n${text}` : text);
    } else {
      parts.push(text || 'Lanjutkan.');
    }
    if (attachments.length) {
      parts.push(`File audio yang diunggah user (path relatif dari root proyek):\n${attachments.map((a) => `- ${a}`).join('\n')}`);
    }
    return parts.join('\n\n');
  }

  function run(s, prompt) {
    if (running.has(s.id)) throw new StudioError(409, 'AI masih mengerjakan proyek ini');
    if (running.size >= maxRunning) throw new StudioError(429, `Sudah ada ${running.size} proyek yang sedang dikerjakan. Tunggu salah satunya selesai.`);
    if (!existsSync(join(root, '.claude', 'skills', s.skill))) throw new StudioError(409, `Skill '${s.skill}' tidak ada di ${root}`);
    const viaOc = isOc(s);
    let child;
    if (viaOc) {
      if (!oc) throw new StudioError(409, 'Mesin opencode tidak aktif di server (cek perintah opencode / STUDIO_OPENCODE)');
      child = spawn(oc.bin, opencodeArgs({ model: modelOf(s), session: s.ocSession, title: s.title }), {
        cwd: root,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, OPENCODE_CONFIG_CONTENT: opencodeConfig(ocRules), OPENCODE_DISABLE_AUTOUPDATE: '1' },
      });
    } else {
      const configDir = configDirFor(s);
      if (!configDir) throw new StudioError(409, `Instance Claude '${s.instanceId}' tidak ditemukan di server`);
      if (!opts.spawn) ensureWorkspaceTrusted(configDir, root);
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-mode', 'acceptEdits',
        '--allowedTools', ALLOWED_TOOLS.join(','),
        '--disallowedTools', DISALLOWED_TOOLS.join(','),
        '--append-system-prompt', SYSTEM_PROMPT,
        ...(s.started ? ['--resume', claudeSid(s)] : ['--session-id', claudeSid(s)]),
        ...(opts.model ? ['--model', opts.model] : []),
      ];
      child = spawn(claudeBin, args, {
        cwd: root,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1800000' },
      });
    }
    const ctl = { child, stopped: false, timedOut: false };
    running.set(s.id, ctl);
    s.status = 'running';
    s.error = null;
    s.runStartedAt = Date.now();
    s.provider = viaOc ? 'opencode' : 'langganan';
    saveNow(s);

    const startedAt = Date.now();
    const runTexts = [];
    const toolMsgs = new Map();
    let current = null; // pesan asisten yang sedang disambung
    let resultErr = null;
    let gotText = false;
    let toolCalls = 0;
    let stderr = '';
    let buf = '';

    // Subagent opencode berjalan di latar (sesi anak) dan langkahnya tidak ikut di output `opencode run`.
    // Selama run berjalan, sesi anak dibaca berkala lewat `opencode session export` dan tiap tool baru ditampilkan "↳ agen: ...".
    const subs = new Map(); // sessionID -> { agent, seen:Set, idle }
    let subTimer = null;
    let subBusy = null;
    const exportSession = oc?.exportSession || ((sid) => exportOpencodeSession(oc.bin, sid, root));
    function watchSub(sid, agent) {
      const w = subs.get(sid);
      if (w) w.idle = false; // subagent yang sama diberi tugas lanjutan
      else subs.set(sid, { agent, seen: new Set(), idle: false });
      if (!subTimer) subTimer = setInterval(() => pollSubs(), subPollMs);
    }
    function pollSubs() {
      if (subBusy) return subBusy;
      subBusy = (async () => {
        for (const [sid, w] of [...subs]) {
          if (w.idle || finished) continue;
          const data = await exportSession(sid);
          if (!data) continue;
          const { steps, idle } = sessionSteps(data);
          let added = 0;
          for (const st of steps) {
            if (finished) return;
            if (!st.id || w.seen.has(st.id)) continue;
            w.seen.add(st.id);
            const t = normalizeOpencodeTool(st.tool, st.input);
            const m = pushMsg(s, { role: 'tool', text: `↳ ${w.agent}: ${summarizeTool(t.name, t.input, root)}`, tool: t.name, sub: true });
            if (st.error) m.error = oneLine(st.error, 300);
            if (t.name === 'Task' && st.childSession) watchSub(st.childSession, t.input.subagent_type || 'subagent');
            added += 1;
          }
          w.idle = idle;
          if (added) {
            current = null;
            saveSoon(s);
          }
        }
      })().catch((err) => console.error('[studio] progres subagent:', err.message)).finally(() => { subBusy = null; });
      return subBusy;
    }

    // event `opencode run --format json`: step_start / text / tool_use / step_finish / background_wait / error
    const handleOc = (e) => {
      if (e.sessionID && s.ocSession !== e.sessionID && e.type !== 'error') {
        s.ocSession = e.sessionID;
        s.handoff = false;
      }
      const p = e.part || {};
      if (e.type === 'text' && p.text?.trim()) {
        gotText = true;
        runTexts.push(p.text);
        if (current) current.text += `\n\n${p.text}`;
        else current = pushMsg(s, { role: 'assistant', text: p.text });
        return;
      }
      if (e.type === 'tool_use') {
        toolCalls += 1;
        const st = p.state || {};
        const t = normalizeOpencodeTool(p.tool, st.input);
        const m = pushMsg(s, { role: 'tool', text: summarizeTool(t.name, t.input, root), tool: t.name });
        if (st.status === 'error') m.error = oneLine(st.error || st.output || 'gagal', 300);
        current = null;
        // subagent di latar: pantau sesi anaknya agar langkahnya tetap terlihat di chat
        const child = st.metadata?.metadata?.sessionID || st.metadata?.sessionID;
        if (t.name === 'Task' && child) watchSub(child, t.input.subagent_type || 'subagent');
        return;
      }
      if (e.type === 'background_wait' || e.type === 'step_start') {
        if (subs.size) pollSubs(); // menunggu / baru kembali dari subagent: segarkan progresnya sekarang
        return;
      }
      if (e.type === 'step_finish') {
        if (typeof p.cost === 'number') s.costUsd = (s.costUsd || 0) + p.cost;
        return;
      }
      if (e.type === 'error') resultErr = oneLine(e.error?.message || e.error?.data?.message || JSON.stringify(e.error || {}), 500);
    };
    const handle = (e) => {
      if (viaOc) return handleOc(e);
      if (e.type === 'system' && e.subtype === 'init') {
        s.started = true;
        s.handoff = false;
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
      clearInterval(subTimer);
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
        error = spawnErr.code === 'ENOENT' ? `Perintah '${viaOc ? oc.bin : claudeBin}' tidak ditemukan di server` : spawnErr.message;
      } else if (resultErr) {
        error = resultErr;
      } else if (code !== 0) {
        error = oneLine(stderr, 500) || `${viaOc ? 'opencode' : 'Claude'} berhenti dengan kode ${code}`;
      }
      if (error) pushMsg(s, { role: 'system', text: `⚠️ ${error}`, error: true });
      // model yang tidak memanggil tool: hanya menjawab teks tanpa menjalankan apa pun (diberi tahu sekali)
      if (viaOc && !error && !ctl.stopped && toolCalls === 0 && !s.toolWarned) {
        pushMsg(s, {
          role: 'system',
          text: `ℹ️ Balasan ini tidak menjalankan tool apa pun (${engineLabel(OPENCODE_ID)}). Bila seharusnya ada file yang dibuat/skrip yang dijalankan, kirim "lanjutkan kerjakan dengan tool", atau ganti mesin proyek ke akun Claude.`,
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
      throw new StudioError(409, 'Belum ada mesin AI di server: opencode tidak aktif dan tidak ada instance Claude di ~/claude-instances');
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
    if (running.has(id)) throw new StudioError(409, 'AI masih mengerjakan proyek ini. Tunggu atau klik Hentikan.');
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
   * Pindahkan proyek ke mesin lain. Antar akun Claude: transkrip Claude Code disalin agar --resume melanjutkan percakapan.
   * Dari/ke opencode: transkrip tidak bisa dipindah, jadi mesin baru memulai sesi baru dengan ringkasan riwayat chat.
   */
  function switchEngine(id, instanceId) {
    const s = getOr404(id);
    if (running.has(id)) throw new StudioError(409, 'AI masih bekerja. Hentikan dulu atau tunggu selesai.');
    if (!instances().list.includes(instanceId)) throw new StudioError(400, `Mesin '${instanceId}' tidak tersedia di server`);
    if (s.instanceId === instanceId) return view(s);
    const fromOc = isOc(s);
    const toOc = instanceId === OPENCODE_ID;
    const hadHistory = s.messages.some((m) => m.role === 'assistant');
    let note;
    if (!fromOc && !toOc) {
      const from = configDirFor(s);
      const to = dirForInstance(instanceId);
      if (!to) throw new StudioError(409, `Folder akun '${instanceId}' tidak ditemukan`);
      const t = from && transcriptOf(from, claudeSid(s));
      if (t) {
        const dest = join(to, 'projects', t.project);
        mkdirSync(dest, { recursive: true });
        copyFileSync(t.file, join(dest, `${claudeSid(s)}.jsonl`));
        if (existsSync(t.dir)) cpSync(t.dir, join(dest, claudeSid(s)), { recursive: true });
        note = 'Riwayat percakapan ikut dipindah.';
      } else if (s.started) {
        s.started = false;
        s.handoff = hadHistory;
        note = 'Transkrip lama tidak ditemukan; riwayat chat dikirim sebagai ringkasan.';
      }
      if (!opts.spawn) ensureWorkspaceTrusted(to, root);
    } else {
      // ganti jenis mesin: sesi baru di mesin tujuan + ringkasan riwayat
      if (toOc) s.ocSession = null;
      else {
        s.claudeSessionId = randomUUID();
        s.started = false;
      }
      s.handoff = hadHistory;
      note = hadHistory ? 'Riwayat chat dikirim sebagai ringkasan pada pesan berikutnya; file proyek tetap.' : '';
    }
    pushMsg(s, {
      role: 'system',
      text: `🔁 Mesin proyek diganti: ${engineLabel(s.instanceId)} → ${engineLabel(instanceId)}. ${note || ''} Kirim "lanjutkan" untuk meneruskan.`.replace(/\s+/g, ' '),
    });
    s.instanceId = instanceId;
    s.provider = toOc ? 'opencode' : 'langganan';
    s.toolWarned = false;
    saveNow(s);
    return view(s);
  }

  /** Pilih model opencode untuk proyek ini ('' = model default server). Berlaku mulai pesan berikutnya. */
  function setModel(id, model) {
    const s = getOr404(id);
    if (!isOc(s)) throw new StudioError(409, 'Pilihan model hanya untuk mesin opencode');
    if (running.has(id)) throw new StudioError(409, 'AI masih bekerja. Hentikan dulu atau tunggu selesai.');
    const want = String(model ?? '').trim();
    if (want && (!MODEL_RE.test(want) || (ocModels.length && !ocModels.includes(want)))) {
      throw new StudioError(400, `Model '${want.slice(0, 80)}' tidak tersedia di opencode server`);
    }
    const before = modelOf(s);
    s.ocModel = want || null;
    if (modelOf(s) !== before) {
      pushMsg(s, { role: 'system', text: `🧠 Model diganti: ${before || 'default'} → ${modelOf(s) || 'default'}. Berlaku mulai pesan berikutnya; percakapan tetap dilanjutkan.` });
      s.toolWarned = false;
    }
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
    setModel,
    refreshModels,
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
    },
    ready: () => Promise.resolve(null),
  };
}
