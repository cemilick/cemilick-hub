// Render final untuk skill yang TIDAK punya format zip Render Hub (Rani & Reno, horor, pixel, what-if):
// job dibuat di Render Final Video dengan format 'studio' (status RENDERING), Claude merender versi HD
// di proyek Studio, lalu pemantau ini menunggu file video final, menyalinnya ke folder job,
// dan menandai job RENDERED (siap publish/arsip seperti job biasa).
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

const oneLine = (t, n = 300) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const mins = (ms) => `${Math.max(0, Math.round(ms / 60_000))} menit`;
import { makeThumb, probe } from './renderer.js';

export const STUDIO_FORMAT = 'studio';
const MAX_HOURS = 6;
const IDLE_FAIL_MS = 5 * 60_000; // Claude sudah selesai tapi video tak kunjung ada
const HEARTBEAT_MS = 2 * 60_000; // baris status berkala di log job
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
  const lastBeat = new Map(); // jobId -> waktu baris status terakhir
  const lastTail = new Map(); // jobId -> baris render.log (nohup) terakhir yang sudah dicatat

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

  /** Teruskan pesan chat proyek (langkah Claude, balasan, error) ke render.log job. Kursor disimpan di folder job. */
  function mirrorChat(job, s) {
    const cursorFile = join(job.dir, '.chat-cursor');
    let cursor = 0;
    try { cursor = Number(readFileSync(cursorFile, 'utf8')) || 0; } catch { /* belum ada */ }
    if (!cursor) {
      // mulai dari pesan user "Render versi FINAL ..." terakhir
      const start = [...s.messages].reverse().find((m) => m.role === 'user' && /Render versi FINAL/.test(m.text || ''));
      cursor = start ? start.id - 1 : (s.messages.at(-1)?.id ?? 0);
    }
    let last = cursor;
    for (const m of s.messages) {
      if (m.id <= cursor) continue;
      last = m.id;
      if (m.role === 'tool') log(job, `langkah: ${oneLine(m.text, 200)}${m.error ? `  ✖ ${oneLine(m.error, 200)}` : ''}`);
      else if (m.role === 'assistant') log(job, `Claude: ${oneLine(m.text)}`);
      else if (m.role === 'system') log(job, `sistem: ${oneLine(m.text)}`);
    }
    if (last !== cursor) {
      try { writeFileSync(cursorFile, String(last)); } catch { /* opsional */ }
    }
  }

  /** Baris terakhir render.log milik skill (render nohup) bila berubah. */
  function mirrorSkillLog(job) {
    const f = join(studio.root, 'contents', job.slug, 'video', 'render.log');
    if (!existsSync(f)) return;
    const lines = readFileSync(f, 'utf8').split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
    const tail = lines.at(-1);
    if (tail && lastTail.get(job.id) !== tail) {
      lastTail.set(job.id, tail);
      log(job, `render.log: ${oneLine(tail, 200)}`);
    }
  }

  function heartbeat(job, text) {
    if (now() - (lastBeat.get(job.id) || 0) < HEARTBEAT_MS) return;
    lastBeat.set(job.id, now());
    log(job, text);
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
    const s = studio.get(sid);
    mirrorChat(job, s);
    mirrorSkillLog(job);
    const found = findVideo(job.slug, started);
    if (found) {
      heartbeat(job, `video ditemukan (${(found.size / 1e6).toFixed(1)} MB), menunggu selesai ditulis${running ? ' dan Claude selesai' : ''}`);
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
    if (running) return heartbeat(job, `Claude masih bekerja (${mins(now() - started)} sejak mulai)`);
    if (renderLogFresh(job.slug)) return heartbeat(job, `render berjalan di background (${mins(now() - started)} sejak mulai)`);
    if (s.status === 'error') return fail(job, sid, s.error || 'Claude berhenti dengan error');
    const idle = now() - Math.max(s.updatedAt || 0, started);
    if (idle > IDLE_FAIL_MS) {
      const reply = [...s.messages].reverse().find((m) => m.role === 'assistant');
      return fail(job, sid, `Claude berhenti tanpa menghasilkan contents/${job.slug}/video/${job.slug}.mp4.${reply ? ` Balasan terakhir: "${oneLine(reply.text, 240)}"` : ''} Balas di chat proyek lalu klik Render final lagi.`);
    }
    heartbeat(job, `Claude sudah berhenti tetapi video final belum ada; menunggu ${mins(IDLE_FAIL_MS - idle)} lagi sebelum dianggap gagal`);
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
