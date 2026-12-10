import { spawn } from 'node:child_process';
import { copyFile, rm } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { findCaption } from './caption.js';

// Render final HD skill Studio (selain explain-video yang lewat hub:pack) TANPA Claude:
// worker antrean menjalankan skrip render milik skill langsung di root FBPRO.
// Hasil: contents/<slug>/video/<slug>.mp4 -> disalin ke folder job sebagai output.mp4.

export const SKILL_FORMAT = 'skill';

const SCRIPTS = {
  'horror-lantern': 'horror-lantern/scripts/horror.py',
  'pixel-series': 'pixel-series/scripts/pixel.py',
  'rani-reno-video': 'rani-reno-video/scripts/produce.py',
  'explain-video': 'explain-video/scripts/explain.py',
};
export const SCRIPT_SKILLS = new Set([...Object.keys(SCRIPTS), 'zach-d-films']);
export const CAPTION_SKILLS = new Set(Object.keys(SCRIPTS)); // punya pembuat caption 0 token
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

export class SkillRenderError extends Error { }

function python(root) {
  for (const p of [join(root, '.venv', 'bin', 'python'), join(root, '.venv', 'Scripts', 'python.exe')]) {
    if (existsSync(p)) return p;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Proyek zach-d-films di contents/<slug>/: folder berisi render.mjs (contents/<slug>/ itu sendiri atau subfolder,
 * mis. 3d/) dan voice-over vo.wav (di audio/ proyek atau audio/ milik slug). Return { proj, voice, missing }.
 */
export function zachProject(root, slug) {
  const base = join(root, 'contents', slug);
  if (!existsSync(base)) return { proj: null, voice: null, missing: [`contents/${slug}/`] };
  const dirs = [base, ...readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !['node_modules', 'video', 'audio', 'naskah', 'review'].includes(e.name))
    .map((e) => join(base, e.name))];
  const proj = dirs.find((d) => existsSync(join(d, 'render.mjs'))) || null;
  const voices = [
    ...(proj ? [join(proj, 'audio', 'vo.wav'), join(proj, 'vo.wav')] : []),
    join(base, 'audio', 'vo.wav'), join(base, 'vo.wav'), join(base, 'audio', 'narasi.wav'),
  ];
  const voice = voices.find((f) => existsSync(f)) || null;
  const missing = [...(proj ? [] : ['render.mjs']), ...(voice ? [] : ['audio/vo.wav'])];
  return { proj, voice, missing };
}

/**
 * Daftar langkah (perintah) render final HD untuk satu skill. Lempar SkillRenderError bila proyek belum siap.
 * Setiap langkah: { cmd, args, cwd }.
 */
export function finalPlan(root, skill, slug) {
  if (!SLUG_RE.test(slug || '')) throw new SkillRenderError(`Slug tidak valid: ${slug}`);
  const out = join(root, 'contents', slug, 'video', `${slug}.mp4`);
  if (skill === 'zach-d-films') {
    const { proj, voice, missing } = zachProject(root, slug);
    if (missing.length) throw new SkillRenderError(`${missing.join(' dan ')} tidak ditemukan di contents/${slug}/ (atau subfoldernya, mis. 3d/)`);
    return {
      out,
      steps: [
        { cmd: 'node', args: ['render.mjs', 'video', 'silent.mp4', '30'], cwd: proj },
        {
          cmd: process.env.FFMPEG || 'ffmpeg',
          args: ['-y', '-v', 'error', '-i', 'silent.mp4', '-i', voice, '-map', '0:v', '-map', '1:a',
            '-vf', 'scale=1080:1920:flags=lanczos', '-c:v', 'libx264', '-crf', '17', '-pix_fmt', 'yuv420p',
            '-af', 'apad,loudnorm=I=-14:TP=-1.5', '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', out],
          cwd: proj,
          mkdir: join(root, 'contents', slug, 'video'),
        },
      ],
    };
  }
  const script = SCRIPTS[skill];
  if (!script) throw new SkillRenderError(`Skill ${skill} belum punya skrip render final`);
  const topic = join('topics', `${slug}.json`);
  if (!existsSync(join(root, topic))) throw new SkillRenderError(`File ${topic} tidak ditemukan`);
  // TANPA --4k: render final skill = HD
  return { out, steps: [{ cmd: python(root), args: [join('.claude', 'skills', script), topic, '--stage', 'render'], cwd: root }] };
}

function killTree(p) {
  if (!p.pid || p.exitCode !== null) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-p.pid, 'SIGTERM');
  } catch { /* sudah mati */ }
  setTimeout(() => {
    try {
      if (p.exitCode === null && process.platform !== 'win32') process.kill(-p.pid, 'SIGKILL');
    } catch { /* sudah mati */ }
  }, 5000).unref();
}

const PROGRESS_RES = [
  /(?:frame|frames?)\D{0,12}(\d+)\s*\/\s*(\d+)/i, // "frame 120/900", "Rendered 120/900"
  /(?:rendered|rendering|encoded)\D{0,12}(\d+)\s*\/\s*(\d+)/i,
];

/** Jalankan satu perintah, teruskan output ke log, panggil onFrac(0..1) bila output memuat progres. */
function runStep(step, { signal, log, onFrac }) {
  return new Promise((ok, fail) => {
    if (signal?.aborted) return fail(new Error('Dibatalkan'));
    const p = spawn(step.cmd, step.args, {
      cwd: step.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      detached: process.platform !== 'win32', // grup proses sendiri -> bisa dibunuh beserta anak-anaknya
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onAbort = () => killTree(p);
    signal?.addEventListener('abort', onAbort, { once: true });
    let tail = '';
    let lastLog = 0;
    let pending = '';
    const eat = (d) => {
      const text = pending + d.toString();
      const parts = text.split(/\r?\n|\r/);
      pending = parts.pop();
      for (const raw of parts) {
        const line = raw.trim();
        if (!line) continue;
        tail = `${tail}\n${line}`.slice(-3000);
        let frac = null;
        for (const re of PROGRESS_RES) {
          const m = re.exec(line);
          if (m && Number(m[2]) > 0) { frac = Math.min(1, Number(m[1]) / Number(m[2])); break; }
        }
        if (frac !== null) {
          onFrac(frac);
          if (Date.now() - lastLog < 15_000) continue; // jangan banjiri log dengan baris progres
          lastLog = Date.now();
        }
        log(line.slice(0, 400));
      }
    };
    p.stdout.on('data', eat);
    p.stderr.on('data', eat);
    p.on('error', (err) => fail(new Error(`${step.cmd}: ${err.message}`)));
    p.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (pending.trim()) eat('\n');
      if (signal?.aborted) return fail(new Error('Dibatalkan'));
      if (code === 0) return ok();
      const last = tail.trim().split('\n').slice(-3).join(' | ');
      fail(new Error(`Render gagal (exit ${code}): ${last}`.slice(0, 900)));
    });
  });
}

/** Caption hasil skill (bila ada), hanya bagian untuk Facebook. */
export function skillCaption(root, slug) {
  return findCaption(root, slug)?.text || '';
}

/**
 * Render final HD satu job format 'skill'. meta = { skill, slug } (dibaca dari job.dir/skill.json).
 * Return { videoPath, bytes, duration } seperti renderJob biasa.
 */
export async function renderSkillJob(job, { root, signal, log = () => { }, onProgress = () => { }, probe, planFor = finalPlan }) {
  const meta = JSON.parse(readFileSync(join(job.dir, 'skill.json'), 'utf8'));
  const plan = planFor(root, meta.skill, meta.slug);
  const t0 = Date.now();
  log(`render final HD ${meta.skill} "${meta.slug}" tanpa Claude (${plan.steps.length} langkah)`);
  for (const [i, step] of plan.steps.entries()) {
    if (step.mkdir) mkdirSync(step.mkdir, { recursive: true });
    log(`$ ${[step.cmd, ...step.args].join(' ')}`);
    await runStep(step, {
      signal,
      log,
      onFrac: (f) => {
        const total = (i + f) / plan.steps.length;
        const el = (Date.now() - t0) / 1000;
        onProgress(Math.min(0.99, total), total > 0.02 ? Math.round((el / total) * (1 - total)) : null);
      },
    });
  }
  if (!existsSync(plan.out) || statSync(plan.out).mtimeMs < t0 - 5000) {
    throw new Error(`Skrip selesai tetapi ${plan.out.slice(root.length + 1)} tidak diperbarui`);
  }
  const dest = join(job.dir, 'output.mp4');
  await rm(dest, { force: true });
  await copyFile(plan.out, dest);
  const info = await probe(dest);
  if (!info.hasAudio) throw new Error('Video hasil render tidak punya audio');
  const long = Math.max(info.width, info.height);
  if (long > 1920) log(`peringatan: video ${info.width}x${info.height} lebih besar dari HD`);
  log(`selesai dalam ${((Date.now() - t0) / 60000).toFixed(1)} menit, ${info.width}x${info.height}, ${info.duration.toFixed(1)} dtk`);
  return { videoPath: dest, bytes: statSync(dest).size, duration: info.duration, caption: skillCaption(root, meta.slug) };
}

/** Perintah pembuat caption skill (0 token), atau null bila skill tidak punya (mis. zach-d-films -> minta Claude). */
export function captionPlan(root, skill, slug) {
  if (!SLUG_RE.test(slug || '')) throw new SkillRenderError(`Slug tidak valid: ${slug}`);
  const script = SCRIPTS[skill];
  if (!script) return null;
  const topic = join('topics', `${slug}.json`);
  if (!existsSync(join(root, topic))) throw new SkillRenderError(`File ${topic} tidak ditemukan`);
  return { cmd: python(root), args: [join('.claude', 'skills', script), topic, '--stage', 'caption'], cwd: root };
}

/** Buat caption.txt lewat skrip skill. Return { file, text }. */
export async function generateCaption(root, skill, slug, { log = () => { } } = {}) {
  const step = captionPlan(root, skill, slug);
  if (!step) throw new SkillRenderError(`Skill ${skill} tidak punya pembuat caption otomatis`);
  await runStep(step, { signal: AbortSignal.timeout(120_000), log, onFrac: () => { } });
  const cap = findCaption(root, slug);
  if (!cap) throw new SkillRenderError('Skrip selesai tetapi caption.txt tetap kosong. Cek blok "caption" di topik.');
  return cap;
}
