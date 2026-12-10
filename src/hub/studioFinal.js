// Render final untuk skill yang TIDAK punya format zip Render Hub (Rani & Reno, horor, pixel, what-if):
// job dibuat di Render Final Video dengan format 'studio' (status RENDERING), Claude merender versi HD
// di proyek Studio, lalu pemantau ini menunggu file video final, menyalinnya ke folder job,
// dan menandai job RENDERED (siap publish/arsip seperti job biasa).
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeThumb, probe } from './renderer.js';

export const STUDIO_FORMAT = 'studio';
const MAX_HOURS = 6;
const IDLE_FAIL_MS = 15 * 60_000; // Claude sudah selesai tapi video tak kunjung ada
const STABLE_MS = 20_000; // ukuran file tidak berubah selama ini = selesai ditulis

export function finalPrompt(slug) {
  return [
    `Render versi FINAL proyek ini sekarang (slug \`${slug}\`).`,
    '- Resolusi HD saja: 1080x1920 (atau 1920x1080 bila videonya 16:9). JANGAN render 4K dan jangan memakai flag --4k.',
    '- Pakai perintah render final skill ini (tanpa --preview). Simpan hasilnya di lokasi biasa: `contents/' + slug + '/video/' + slug + '.mp4`.',
    '- Bila perkiraan render ≤ 25 menit jalankan langsung sampai selesai. Bila lebih lama, jalankan dengan nohup dan log ke `contents/' + slug + '/video/render.log`, lalu laporkan.',
    '- Setelah selesai, sebut path video final dan caption-nya. Render Hub otomatis memasukkan video ke Render Final Video.',
  ].join('\n');
}

const dbTime = (s) => (s ? Date.parse(`${String(s).replace(' ', 'T')}Z`) : Date.now());

/**
 * @param {{ hubStore, studio, jobsRoot: string, notify?: (text: string) => void, intervalMs?: number, now?: () => number }} deps
 */
export function createStudioFinal({ hubStore, studio, jobsRoot, notify = () => {}, intervalMs = 20_000, now = Date.now }) {
  const lastSeen = new Map(); // jobId -> "size:mtime"
  const busy = new Set();

  function log(job, line) {
    try {
      mkdirSync(job.dir, { recursive: true });
      appendFileSync(join(job.dir, 'render.log'), `[${new Date().toISOString()}] ${line}\n`);
    } catch { /* log opsional */ }
  }

  function fail(job, sid, message) {
    hubStore.setStatus(job.id, 'FAILED', message.slice(0, 1000));
    log(job, `GAGAL: ${message}`);
    if (sid) studio.note(sid, `⚠️ Render final (job #${job.id}) gagal: ${message}`, true);
    notify(`⚠️ Render final "${job.title}" (job #${job.id}) gagal: ${message.slice(0, 300)}`);
  }

  /** Video final terbaru di contents/<slug>/video/ yang dibuat setelah job dimulai. */
  function findVideo(slug, since) {
    const dir = join(studio.root, 'contents', slug, 'video');
    if (!existsSync(dir)) return null;
    let best = null;
    for (const name of readdirSync(dir)) {
      if (!/\.mp4$/i.test(name) || /-preview\.mp4$/i.test(name) || name.startsWith('.')) continue;
      const file = join(dir, name);
      const st = statSync(file);
      if (!st.isFile() || st.mtimeMs < since - 5_000) continue;
      if (!best || st.mtimeMs > best.mtime) best = { file, size: st.size, mtime: st.mtimeMs };
    }
    return best;
  }

  function renderLogFresh(slug) {
    const f = join(studio.root, 'contents', slug, 'video', 'render.log');
    return existsSync(f) && now() - statSync(f).mtimeMs < 3 * 60_000;
  }

  function readCaption(slug) {
    const base = join(studio.root, 'contents', slug);
    const f = [join(base, 'video', 'caption-fb.txt'), join(base, 'caption.txt'), join(base, 'video', 'caption.txt')].find(existsSync);
    return f ? readFileSync(f, 'utf8').trim().slice(0, 5000) : '';
  }

  async function finalize(job, sid, found) {
    const out = join(job.dir, 'output.mp4');
    mkdirSync(job.dir, { recursive: true });
    await copyFile(found.file, out);
    let info = { width: 0, height: 0, duration: 0, hasAudio: true };
    try { info = await probe(out); } catch (err) { log(job, `ffprobe: ${err.message}`); }
    hubStore.setRendered(job.id, { videoPath: out, bytes: statSync(out).size, duration: info.duration || null });
    if (!job.caption) {
      const caption = readCaption(job.slug);
      if (caption) hubStore.setCaption(job.id, caption);
    }
    const res = info.width ? `${info.width}x${info.height}` : 'resolusi tidak diketahui';
    const big = Math.max(info.width, info.height) > 1920;
    log(job, `OK ${found.file} -> output.mp4 (${res}, ${(statSync(out).size / 1e6).toFixed(1)} MB)`);
    await makeThumb(out, job.id, Math.min(2, (info.duration || 6) / 3)).catch((e) => log(job, e.message));
    if (sid) {
      studio.note(sid, `✅ Video final (${res}) masuk Render Final Video sebagai job #${job.id}, siap dipublish.${big ? ' ⚠️ Resolusinya di atas HD.' : ''}`);
    }
    notify(`🎞️ Render final "${job.title}" selesai (${res}). Siap dipublish dari Render Final Video (job #${job.id}).`);
  }

  async function check(job) {
    const sid = studio.findByJob(job.id);
    if (!sid) return fail(job, null, 'Proyek Studio-nya sudah dihapus');
    const started = dbTime(job.render_started_at || job.created_at);
    if (now() - started > MAX_HOURS * 3600_000) return fail(job, sid, `Tidak selesai dalam ${MAX_HOURS} jam`);

    const running = studio.isRunning(sid);
    const found = findVideo(job.slug, started);
    if (found) {
      const key = `${found.size}:${found.mtime}`;
      const stable = lastSeen.get(job.id) === key && now() - found.mtime > STABLE_MS;
      lastSeen.set(job.id, key);
      // tunggu Claude selesai (verify/caption) kecuali render-nya berjalan di background
      if (stable && (!running || now() - found.mtime > 120_000)) {
        lastSeen.delete(job.id);
        return finalize(job, sid, found);
      }
      return;
    }
    if (running || renderLogFresh(job.slug)) return;
    const s = studio.get(sid);
    if (s.status === 'error') return fail(job, sid, s.error || 'Claude berhenti dengan error');
    if (now() - Math.max(s.updatedAt || 0, started) > IDLE_FAIL_MS) {
      return fail(job, sid, `Claude sudah selesai tetapi video final contents/${job.slug}/video/*.mp4 tidak ditemukan. Cek chat proyek.`);
    }
  }

  async function tick() {
    for (const job of hubStore.listExternalRendering()) {
      if (busy.has(job.id)) continue;
      busy.add(job.id);
      try {
        await check(job);
      } catch (err) {
        console.error(`[studio-final #${job.id}]`, err.message);
      } finally {
        busy.delete(job.id);
      }
    }
  }

  /** Mulai render final lewat Claude. Return job. */
  function start(sessionId, { slug, title }) {
    const dir = join(jobsRoot, `${Date.now()}-studio-${sessionId.slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const job = hubStore.createJob({ slug, title, format: STUDIO_FORMAT, caption: '', dir });
    hubStore.startExternal(job.id);
    log(job, `render final HD oleh Claude (proyek Studio ${sessionId})`);
    try {
      studio.send(sessionId, { text: finalPrompt(slug) });
    } catch (err) {
      hubStore.setStatus(job.id, 'FAILED', err.message);
      hubStore.deleteJob(job.id);
      throw err;
    }
    return hubStore.getJob(job.id);
  }

  /** Batalkan dari Render Final Video: hentikan Claude bila sedang bekerja. */
  function cancel(jobId) {
    const job = hubStore.getJob(jobId);
    if (!job || job.format !== STUDIO_FORMAT || job.status !== 'RENDERING') return false;
    const sid = studio.findByJob(jobId);
    if (sid && studio.isRunning(sid)) {
      try { studio.stop(sid); } catch { /* sudah berhenti */ }
    }
    hubStore.setStatus(jobId, 'CANCELLED', null);
    log(job, 'DIBATALKAN dari Render Final Video');
    if (sid) studio.note(sid, `Render final (job #${jobId}) dibatalkan dari Render Final Video.`);
    return true;
  }

  const timer = setInterval(() => tick().catch((err) => console.error('[studio-final]', err.message)), intervalMs);
  timer.unref?.();
  return { start, cancel, tick, stop: () => clearInterval(timer) };
}
