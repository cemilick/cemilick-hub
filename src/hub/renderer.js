import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { extname, join, resolve, sep } from 'node:path';
import { setPriority } from 'node:os';
import { config } from '../config.js';
import { projectDir } from './bundle.js';
import { SKILL_FORMAT, renderSkillJob } from './skillRender.js';

// Render 1080x1920 dari proyek 3D yang diunggah.
// Keamanan: kode dari zip HANYA dijalankan di dalam halaman Chromium. render.mjs bawaan zip tidak dipakai;
// script Node pengendali render ini milik server sendiri.
const WIDTH = 720;
const HEIGHT = 1280;
const SCALE = 1.5; // 720x1280 layout -> 1080x1920
export const OUT_W = WIDTH * SCALE;
export const OUT_H = HEIGHT * SCALE;
const NICE = 10;

const require = createRequire(import.meta.url);
/** Folder paket di node_modules (tanpa bergantung pada "exports" package.json). */
function packageRoot(name) {
  for (const base of require.resolve.paths(name) ?? []) {
    const dir = join(base, ...name.split('/'));
    if (existsSync(join(dir, 'package.json'))) return dir;
  }
  throw new Error(`Paket ${name} tidak ditemukan (npm install)`);
}
// node_modules yang boleh diakses halaman (versi sama dengan kit animasi: three 0.169, poppins 5.1)
const MODULE_ROOTS = {
  three: packageRoot('three'),
  '@fontsource/poppins': packageRoot('@fontsource/poppins'),
};
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.glb': 'model/gltf-binary',
};

function within(root, rel) {
  const p = resolve(root, rel);
  return p === root || p.startsWith(root + sep) ? p : null;
}

function serveProject(root) {
  const server = createServer((req, res) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
    } catch {
      return res.writeHead(400).end();
    }
    let file = null;
    if (rel.startsWith('node_modules/')) {
      const rest = rel.slice('node_modules/'.length);
      const mod = Object.keys(MODULE_ROOTS).find((m) => rest.startsWith(`${m}/`));
      if (mod) file = within(MODULE_ROOTS[mod], rest.slice(mod.length + 1));
    } else {
      file = within(root, rel || 'index.html');
    }
    if (!file || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

function glArgs() {
  // Override manual hasil `npm run gpu:check`, mis. RENDER_CHROME_ARGS=--use-gl=angle --use-angle=gl-egl
  const custom = process.env.RENDER_CHROME_ARGS?.trim();
  if (custom) return custom.split(/\s+/);
  if (config.hub.gl === 'swiftshader') return ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
  // Linux: di server (Intel HD 5500) hanya ANGLE Vulkan yang memakai iGPU (gl/egl jatuh ke SwiftShader).
  if (process.platform === 'linux') return ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--enable-features=Vulkan'];
  return ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=default'];
}

function encoderArgs() {
  if (config.hub.encoder === 'vaapi') {
    return ['-vaapi_device', process.env.VAAPI_DEVICE || '/dev/dri/renderD128',
      '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-qp', '20'];
  }
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p'];
}

function lowerPriority(pid) {
  if (!pid) return;
  try {
    setPriority(pid, NICE);
  } catch {
    /* tidak didukung / tidak diizinkan: abaikan */
  }
}

export const thumbsDir = () => resolve(config.hub.dir, 'thumbs');
export const thumbPath = (jobId) => join(thumbsDir(), `${jobId}.jpg`);

/** Thumbnail 360x640 dari detik ke-`at` video (disimpan terpisah agar tetap ada setelah arsip). */
export function makeThumb(videoPath, jobId, at = 2) {
  mkdirSync(thumbsDir(), { recursive: true });
  const out = thumbPath(jobId);
  return new Promise((ok, fail) => {
    const p = spawn(config.hub.ffmpeg, ['-y', '-v', 'error', '-ss', String(at), '-i', videoPath, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', out]);
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', fail);
    p.on('close', (code) => (code === 0 && existsSync(out) ? ok(out) : fail(new Error(`thumbnail gagal: ${err.trim().slice(-200)}`))));
  });
}

/** ffprobe -> { width, height, duration, hasAudio } */
export function probe(file) {
  return new Promise((ok, fail) => {
    const p = spawn(config.hub.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', file]);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', fail);
    p.on('close', (code) => {
      if (code) return fail(new Error(`ffprobe exit ${code}`));
      const j = JSON.parse(out);
      const v = j.streams.find((s) => s.codec_type === 'video') ?? {};
      ok({ width: v.width, height: v.height, duration: Number(j.format?.duration), hasAudio: j.streams.some((s) => s.codec_type === 'audio') });
    });
  });
}

/**
 * Render satu job. onProgress(fraction, etaSec). signal: AbortSignal untuk membatalkan.
 * Return { videoPath, bytes, duration }.
 */
export async function renderJob(jobDir, { onProgress = () => {}, signal, log = () => {} } = {}) {
  const root = resolve(projectDir(jobDir));
  const audio = join(jobDir, 'audio', 'mix.wav');
  const out = join(jobDir, 'output.mp4');
  const tmpOut = join(jobDir, 'output.tmp.mp4');
  const fps = config.hub.fps;

  const server = await serveProject(root);
  let browser;
  let ff;
  try {
    browser = await chromium.launch({
      args: [...glArgs()],
      ...(process.env.RENDER_CHANNEL ? { channel: process.env.RENDER_CHANNEL } : {}),
    });
    lowerPriority(browser.process?.()?.pid);
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: SCALE });
    let pageErr = null;
    page.on('pageerror', (e) => {
      pageErr = e.message;
      log(`[pageerror] ${e.message}`);
    });
    page.on('console', (m) => {
      if (m.type() === 'error') log(`[page] ${m.text()}`);
    });

    await page.goto(`http://127.0.0.1:${server.address().port}/index.html?render=1`);
    await page.waitForFunction(() => window.renderAt && window.ready, null, { timeout: 90_000 }).catch(() => {
      throw new Error(`Halaman tidak siap: ${pageErr || 'renderAt/ready tidak ditemukan'}`);
    });
    await page.evaluate(() => window.ready);
    const gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2') || document.createElement('canvas').getContext('webgl');
      if (!gl) return 'tanpa WebGL';
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    });
    log(`WebGL: ${gpu}`);
    const duration = Number(await page.evaluate(() => window.DURATION));
    if (!Number.isFinite(duration) || duration <= 0 || duration > 600) throw new Error(`DURATION tidak valid: ${duration}`);

    const frames = Math.floor(duration * fps);
    log(`render ${OUT_W}x${OUT_H} @${fps}fps, ${frames} frame, durasi ${duration.toFixed(1)} dtk, encoder ${config.hub.encoder}`);

    ff = spawn(config.hub.ffmpeg, [
      '-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-',
      '-i', audio, '-map', '0:v', '-map', '1:a', ...encoderArgs(), '-r', String(fps),
      '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', tmpOut,
    ], { stdio: ['pipe', 'ignore', 'pipe'] });
    lowerPriority(ff.pid);
    let ffErr = '';
    ff.stderr.on('data', (d) => (ffErr = (ffErr + d).slice(-4000)));
    const ffDone = new Promise((ok) => ff.on('close', ok));
    ff.on('error', (e) => (ffErr += `\n${e.message}`));
    ff.stdin.on('error', () => {}); // ffmpeg mati duluan -> ditangani lewat exit code

    const t0 = Date.now();
    for (let n = 0; n < frames; n++) {
      if (signal?.aborted) throw new Error('Dibatalkan');
      if (pageErr) throw new Error(`Error di halaman: ${pageErr}`);
      await page.evaluate((t) => window.renderAt(t), n / fps);
      const buf = await page.screenshot({ clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT }, type: 'jpeg', quality: 92 });
      if (ff.exitCode !== null) throw new Error(`ffmpeg berhenti: ${ffErr.trim()}`);
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
      if (n % 30 === 0 || n === frames - 1) {
        const per = (Date.now() - t0) / (n + 1);
        onProgress((n + 1) / frames, Math.round(((frames - n - 1) * per) / 1000));
        if (n % 300 === 0) log(`frame ${n}/${frames}, ${per.toFixed(0)} ms/frame`);
      }
    }
    ff.stdin.end();
    const code = await ffDone;
    if (code !== 0) throw new Error(`ffmpeg gagal (exit ${code}): ${ffErr.trim().slice(-500)}`);
    ff = null;
    log(`render selesai dalam ${((Date.now() - t0) / 60000).toFixed(1)} menit`);

    const info = await probe(tmpOut);
    if (info.width !== OUT_W || info.height !== OUT_H) throw new Error(`Ukuran video ${info.width}x${info.height}, seharusnya ${OUT_W}x${OUT_H}`);
    if (!info.hasAudio) throw new Error('Video hasil render tidak punya audio');
    if (Math.abs(info.duration - duration) > 1) throw new Error(`Durasi ${info.duration.toFixed(1)} dtk, seharusnya ${duration.toFixed(1)} dtk`);

    await rm(out, { force: true });
    await rename(tmpOut, out);
    return { videoPath: out, bytes: statSync(out).size, duration: info.duration };
  } finally {
    if (ff) ff.kill('SIGKILL');
    await browser?.close().catch(() => {});
    server.close();
    await rm(tmpOut, { force: true }).catch(() => {});
  }
}

/** Antrean render: satu job sekaligus. */
export function startRenderWorker(hubStore, { notify = () => {}, intervalMs = 10_000, skillRoot = null } = {}) {
  let current = null; // { id, controller }
  let stopped = false;

  for (const { id } of hubStore.recoverRendering()) console.log(`[render] job #${id} dikembalikan ke antrean (restart)`);

  async function loop() {
    if (current || stopped) return;
    const job = hubStore.claimRender();
    if (!job) return;
    const controller = new AbortController();
    current = { id: job.id, controller };
    const logFile = createWriteStream(join(job.dir, 'render.log'), { flags: 'a' });
    // Folder job hilang/tidak bisa ditulis: jangan sampai error stream mematikan seluruh proses bot.
    logFile.on('error', (err) => console.error(`[render #${job.id}] tidak bisa menulis log: ${err.message}`));
    const log = (line) => {
      const s = `[${new Date().toISOString()}] ${line}`;
      console.log(`[render #${job.id}] ${line}`);
      logFile.write(`${s}\n`);
    };
    let lastSave = 0;
    try {
      const onProgress = (p, eta) => {
        if (Date.now() - lastSave > 3000 || p >= 1) {
          lastSave = Date.now();
          hubStore.setProgress(job.id, p, eta);
        }
      };
      let res;
      if (job.format === SKILL_FORMAT) {
        if (!skillRoot) throw new Error('Root FBPRO (STUDIO_DIR) belum diatur');
        if (!existsSync(join(job.dir, 'skill.json'))) throw new Error('Data job tidak ditemukan di server (folder job terhapus?)');
        log(`mulai render final "${job.title}"`);
        res = await renderSkillJob(job, { root: skillRoot, signal: controller.signal, log, onProgress, probe });
        if (res.caption && !hubStore.getJob(job.id)?.caption) hubStore.setCaption(job.id, res.caption);
      } else {
        if (!existsSync(join(job.dir, 'project', 'index.html'))) throw new Error('File proyek tidak ditemukan di server (folder job terhapus?)');
        log(`mulai render "${job.title}"`);
        res = await renderJob(job.dir, { signal: controller.signal, log, onProgress });
      }
      hubStore.setRendered(job.id, res);
      log(`OK ${(res.bytes / 1e6).toFixed(1)} MB`);
      await makeThumb(res.videoPath, job.id, Math.min(2, res.duration / 3)).catch((e) => log(e.message));
      notify(job, 'rendered');
    } catch (err) {
      const cancelled = controller.signal.aborted;
      hubStore.setStatus(job.id, cancelled ? 'CANCELLED' : 'FAILED', cancelled ? null : err.message.slice(0, 1000));
      log(`${cancelled ? 'DIBATALKAN' : 'GAGAL'}: ${err.message}`);
      if (!cancelled) notify(job, 'failed', err.message);
    } finally {
      logFile.end();
      current = null;
      setImmediate(loop);
    }
  }

  const timer = setInterval(loop, intervalMs);
  setImmediate(loop);
  return {
    kick: () => setImmediate(loop),
    cancel(id) {
      if (current?.id === id) {
        current.controller.abort();
        return true;
      }
      return hubStore.cancelQueued(id);
    },
    currentId: () => current?.id ?? null,
    stop() {
      stopped = true;
      clearInterval(timer);
      current?.controller.abort();
    },
  };
}
