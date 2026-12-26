import { createServer } from 'node:http';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';
import { todayIn, formatTanggal } from '../time.js';
import { COOKIE_NAME, parseCookies } from './auth.js';
import { BundleError, extractBundle } from './bundle.js';
import { PackError, packProject } from './pack.js';
import { driveConfigured } from './gdrive.js';
import { StudioError } from './studio.js';
import { CAPTION_SKILLS, SKILL_FORMAT, SkillRenderError, captionPlan, finalPlan, generateCaption } from './skillRender.js';
import { findCaption } from './caption.js';
import { getInsights } from './insights.js';
import { makeThumb, thumbPath } from './renderer.js';

// Render Hub hanya melayani API (UI penuh ada di React cemilick.com lewat gateway api.cemilick.com).
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Epoch ms dari kolom waktu SQLite (`YYYY-MM-DD HH:MM:SS`, UTC tanpa sufiks Z). */
const sqliteUtcMs = (value) => {
  if (!value) return 0;
  const s = String(value);
  return Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
};

/**
- Web Render Hub.
- deps: { hubStore, store, auth, worker, archiver, publisher, notifyChatId, tg(text) }
 */
export function startHubServer(deps) {
  const { hubStore, store, auth, worker, archiver, studio, publisher, notifyChatId, tg } = deps;
  const tz = config.schedule.timezone;
  const jobsRoot = resolve(config.hub.dir, 'jobs');
  const incoming = resolve(config.hub.dir, 'incoming');
  mkdirSync(jobsRoot, { recursive: true });
  mkdirSync(incoming, { recursive: true });
  const clientIp = (req) =>
    (config.hub.trustCloudflare && req.headers['cf-connecting-ip']) || req.socket.remoteAddress || '?';

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store', ...headers });
    res.end(body);
  }
  const json = (res, status, obj, headers = {}) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', ...headers });

  function cookie(value, maxAge) {
    return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.hub.secureCookie ? '; Secure' : ''}`;
  }

  // Tolak request lintas situs untuk aksi yang mengubah data (tambahan dari SameSite=Strict).
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return req.headers['x-hub'] === '1';
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }

  async function readBody(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw new HttpError(413, 'Body terlalu besar');
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function jobView(j) {
    let queueStatus = j.queue_status;
    if (j.queue_id && !queueStatus) {
      hubStore.setQueue(j.id, null); // item antrean dihapus lewat /hapus
      queueStatus = null;
    }
    return {
      id: j.id,
      slug: j.slug,
      title: j.title,
      format: j.format,
      studioId: studio?.findByJob(j.id) ?? null,
      // tombol "Generate caption" hanya bila caption kosong dan skill-nya punya pembuat caption
      canGenCaption: !j.caption?.trim() && !j.queue_id && !j.posted_at ? CAPTION_SKILLS.has(skillOfJob(j)) : false,
      caption: j.caption,
      status: j.status,
      progress: j.progress,
      eta: j.eta_sec,
      error: j.error,
      bytes: j.video_bytes,
      duration: j.duration,
      createdAt: j.created_at,
      renderedAt: j.rendered_at,
      queueId: queueStatus ? j.queue_id : null,
      queueStatus,
      queueError: j.queue_error,
      scheduledDate: j.scheduled_date,
      scheduledLabel: j.scheduled_date ? formatTanggal(j.scheduled_date) : null,
      postedAt: j.posted_at,
      fbVideoId: j.fb_video_id,
      archiveStatus: j.archive_status,
      archiveError: j.archive_error,
      archivedAt: j.archived_at,
      driveUrl: j.drive_folder_url,
      hasVideo: Boolean(j.video_path && j.archive_status !== 'ARCHIVED' && existsSync(j.video_path)),
      hasThumb: existsSync(thumbPath(j.id)) || Boolean(j.video_path && existsSync(j.video_path)),
    };
  }

  function getJobOr404(id) {
    const j = hubStore.getJob(id);
    if (!j) throw new HttpError(404, 'Job tidak ditemukan');
    return j;
  }

  function requireRendered(j) {
    if (j.status !== 'RENDERED' || !j.video_path || !existsSync(j.video_path)) throw new HttpError(409, 'Video belum selesai dirender');
    if (j.posted_at) throw new HttpError(409, 'Video ini sudah tayang');
  }

  async function handleUpload(req, res) {
    const limit = config.hub.maxUploadMb * 1024 * 1024;
    if (Number(req.headers['content-length'] || 0) > limit) throw new HttpError(413, `Zip maksimal ${config.hub.maxUploadMb} MB`);
    const name = randomBytes(8).toString('hex');
    const zipTmp = join(incoming, `${name}.zip`);
    const dir = join(jobsRoot, `${Date.now()}-${name}`);
    let size = 0;
    try {
      await pipeline(
        req,
        async function* (src) {
          for await (const c of src) {
            size += c.length;
            if (size > limit) throw new HttpError(413, `Zip maksimal ${config.hub.maxUploadMb} MB`);
            yield c;
          }
        },
        createWriteStream(zipTmp),
      );
      if (size === 0) throw new HttpError(400, 'File kosong');
      const job = await ingestZip(zipTmp, dir);
      json(res, 201, { job: jobView(job) });
    } finally {
      await rm(zipTmp, { force: true }).catch(() => { });
    }
  }

  /** Validasi + ekstrak zip ke folder job baru, lalu masukkan ke antrean render. */
  async function ingestZip(zipTmp, dir) {
    try {
      mkdirSync(dir, { recursive: true });
      const manifest = extractBundle(zipTmp, dir);
      renameSync(zipTmp, join(dir, 'bundle.zip'));
      const job = hubStore.createJob({ ...manifest, dir });
      worker.kick();
      return hubStore.getJob(job.id);
    } catch (err) {
      await rm(dir, { recursive: true, force: true }).catch(() => { });
      if (err instanceof BundleError) throw new HttpError(400, err.message);
      throw err;
    }
  }

  // Studio -> "Render final" (selalu HD, tanpa Claude):
  //   Explainer 3D : hub:pack di server -> antrean worker (renderer Hub, GPU)
  //   skill lain   : job 'skill' -> worker menjalankan skrip render final skill (--stage render, HD)
  async function studioFinal(id) {
    const info = studio.finalInfo(id);
    if (studio.isRunning(id)) throw new HttpError(409, 'Claude masih bekerja. Tunggu sampai selesai.');
    if (!info.slug) throw new HttpError(400, 'Slug proyek belum diketahui (belum ada file di contents/<slug>/).');
    if (info.jobId) {
      const prev = hubStore.getJob(info.jobId);
      if (prev && !['FAILED', 'CANCELLED'].includes(prev.status)) {
        throw new HttpError(409, `Proyek ini sudah ada di Render Final Video (job #${prev.id}, ${prev.status}).`);
      }
    }
    const title = topicTitle(info.slug) || studio.get(id).title;
    // caption wajib ada sebelum render final (skrip skill membuatnya sesudah audio masuk / saat preview)
    const caption = findCaption(studio.root, info.slug);
    if (!caption) {
      throw new HttpError(400, `Caption belum ada (contents/${info.slug}/caption.txt). Minta Claude di chat: "buat caption", lalu klik Render final lagi.`);
    }
    if (!info.hub) {
      const skill = studio.get(id).skill;
      try {
        finalPlan(studio.root, skill, info.slug); // cek proyek siap sebelum masuk antrean
      } catch (err) {
        if (err instanceof SkillRenderError) throw new HttpError(400, `Render final belum bisa: ${err.message}`);
        throw err;
      }
      const dir = join(jobsRoot, `${Date.now()}-${randomBytes(8).toString('hex')}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'skill.json'), JSON.stringify({ skill, slug: info.slug, sessionId: id }));
      const job = hubStore.createJob({ slug: info.slug, title, format: SKILL_FORMAT, caption: caption.text, dir });
      worker.kick();
      const session = studio.markFinal(id, {
        jobId: job.id,
        text: `🎞️ ${info.slug} masuk antrean Render Final Video sebagai job #${job.id} (HD, skrip render skill di server). Chat dikunci sampai render selesai atau dibatalkan.`,
      });
      return { job: jobView(job), session: withJob(session) };
    }
    let packed;
    try {
      packed = packProject(studio.root, info.slug);
    } catch (err) {
      if (err instanceof PackError) throw new HttpError(400, `hub:pack gagal: ${err.message}`);
      throw err;
    }
    const name = randomBytes(8).toString('hex');
    const zipTmp = join(incoming, `${name}.zip`);
    mkdirSync(incoming, { recursive: true });
    packed.zip.writeZip(zipTmp);
    try {
      const job = await ingestZip(zipTmp, join(jobsRoot, `${Date.now()}-${name}`));
      const extra = packed.warnings.map((w) => ` ⚠️ ${w}`).join('');
      const session = studio.markFinal(id, {
        jobId: job.id,
        text: `🎬 ${info.slug} dibungkus (hub:pack) dan masuk antrean Render Final Video sebagai job #${job.id} (HD 1080×1920, GPU server). Chat dikunci sampai render selesai atau dibatalkan.${extra}`,
      });
      return { job: jobView(job), session: withJob(session) };
    } finally {
      await rm(zipTmp, { force: true }).catch(() => { });
    }
  }

  /** Skill asal sebuah job (untuk membuat caption), atau null. */
  function skillOfJob(j) {
    if (j.format === SKILL_FORMAT) {
      try { return JSON.parse(readFileSync(join(j.dir, 'skill.json'), 'utf8')).skill || null; } catch { /* folder job hilang */ }
    }
    const sid = studio?.findByJob(j.id);
    if (sid) {
      try { return studio.get(sid).skill; } catch { /* proyek dihapus */ }
    }
    return j.format === 'explain' ? 'explain-video' : null;
  }
  const skillsRoot = () => studio?.root || config.studio.dir;

  const CAPTION_PROMPT = (slug) => `Buat caption untuk proyek ini sekarang dan simpan di \`contents/${slug}/caption.txt\` (judul/hook, isi singkat 2-4 kalimat, ajakan komentar, 4-8 hashtag). Jangan merender apa pun. Sebut path file-nya setelah selesai.`;

  async function studioCaption(id) {
    if (studio.isRunning(id)) throw new HttpError(409, 'Claude masih bekerja. Tunggu sampai selesai.');
    const { slug } = studio.finalInfo(id);
    if (!slug) throw new HttpError(400, 'Slug proyek belum diketahui (belum ada file di contents/<slug>/).');
    const skill = studio.get(id).skill;
    let plan;
    try {
      plan = captionPlan(skillsRoot(), skill, slug);
    } catch (err) {
      if (err instanceof SkillRenderError) throw new HttpError(400, `Caption belum bisa dibuat: ${err.message}`);
      throw err;
    }
    if (!plan) {
      // skill tanpa pembuat caption (mis. zach-d-films): Claude yang menulis
      assertUnlocked(id, 'Chat');
      return { mode: 'claude', session: withJob(studio.send(id, { text: CAPTION_PROMPT(slug) })) };
    }
    let cap;
    try {
      cap = await generateCaption(skillsRoot(), skill, slug);
    } catch (err) {
      throw new HttpError(400, `Gagal membuat caption: ${err.message}`);
    }
    studio.note(id, `📝 Caption dibuat otomatis (skrip skill, 0 token): \`${cap.file}\``);
    return { mode: 'script', caption: cap, session: withJob(studio.get(id)) };
  }

  /** Job render final yang masih antre/dirender untuk sesi ini (chat & hapus proyek dikunci). */
  function activeFinal(id) {
    const jobId = studio.get(id).final?.jobId;
    const j = jobId ? hubStore.getJob(jobId) : null;
    return j && ['QUEUED', 'RENDERING'].includes(j.status) ? j : null;
  }

  function assertUnlocked(id, what) {
    const j = activeFinal(id);
    if (j) throw new HttpError(423, `${what} dikunci selama render final berjalan (job #${j.id}). Tunggu selesai atau batalkan job-nya.`);
  }

  /** Lengkapi info render final sesi dengan status job yang sebenarnya (job bisa dibatalkan/gagal/dihapus). */
  function withJob(session) {
    const f = session?.final;
    if (!f?.jobId) return session;
    const j = hubStore.getJob(f.jobId);
    const final = j
      ? { ...f, jobStatus: j.status, jobPosted: Boolean(j.posted_at), locked: ['QUEUED', 'RENDERING'].includes(j.status), progress: j.progress }
      : { ...f, jobId: null, jobStatus: null, lastJobId: f.jobId }; // job sudah dihapus
    return { ...session, final };
  }

  function topicTitle(slug) {
    try {
      const f = join(studio.root, 'topics', `${slug}.json`);
      return existsSync(f) ? String(JSON.parse(readFileSync(f, 'utf8')).title || '').slice(0, 200) : '';
    } catch {
      return '';
    }
  }

  async function serveThumb(res, j) {
    let file = thumbPath(j.id);
    if (!existsSync(file)) {
      // Job lama (sebelum fitur thumbnail): buat dari video bila masih ada di server.
      if (!j.video_path || !existsSync(j.video_path)) throw new HttpError(404, 'Thumbnail tidak ada');
      file = await makeThumb(j.video_path, j.id, Math.min(2, (j.duration || 6) / 3));
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    createReadStream(file).pipe(res);
  }

  function serveVideo(req, res, j) {
    if (!j.video_path || !existsSync(j.video_path)) throw new HttpError(404, 'Video tidak ada di server');
    return serveFile(req, res, j.video_path, 'video/mp4', 'private, max-age=300');
  }

  const FILE_TYPES = {
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
    '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.srt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
  };

  /** Kirim file dengan dukungan Range (untuk video/audio yang bisa di-seek). */
  function serveFile(req, res, file, type, cache = 'private, no-cache', extra = {}) {
    const size = statSync(file).size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const base = { ...SECURITY_HEADERS, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache, ...extra };
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : size - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      start = Math.max(0, start);
      end = Math.min(end, size - 1);
      if (start > end) {
        res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      return createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...base, 'Content-Length': size });
    createReadStream(file).pipe(res);
  }

  // ---------- Studio (AI Agent berbasis skill) ----------
  async function studioRoute(req, res, url, path) {
    const body = async () => JSON.parse((await readBody(req, 256 * 1024)) || '{}');

    if (req.method === 'GET' && path === '/api/studio/meta') {
      return json(res, 200, { skills: studio.skills(), instances: studio.instances(), root: studio.root, provider: studio.provider() });
    }
    if (req.method === 'GET' && path === '/api/studio/sessions') {
      return json(res, 200, { sessions: studio.list() });
    }
    if (req.method === 'POST' && path === '/api/studio/sessions') {
      const b = await body();
      return json(res, 201, { session: studio.create({ skill: b.skill, idea: b.idea, instanceId: b.instanceId }) });
    }
    if (req.method === 'GET' && path === '/api/studio/file') {
      const rel = url.searchParams.get('path') || '';
      const file = studio.resolveFile(rel);
      const ext = extname(file).toLowerCase();
      const type = FILE_TYPES[ext] || 'application/octet-stream';
      const download = url.searchParams.get('download') === '1' || type === 'application/octet-stream';
      // teks/JSON dikirim sebagai teks polos agar tidak pernah dieksekusi browser
      const extra = download ? { 'Content-Disposition': `attachment; filename="${basename(file).replace(/"/g, '')}"` } : {};
      return serveFile(req, res, file, type, 'private, no-cache', extra);
    }

    const m = /^\/api\/studio\/sessions\/([0-9a-f-]{36})(?:\/(message|stop|delete|upload|final|caption|engine|model))?$/.exec(path);
    if (!m) throw new HttpError(404, 'Tidak ditemukan');
    const [, id, action] = m;
    if (req.method === 'GET' && !action) return json(res, 200, { session: withJob(studio.get(id)) });
    if (req.method !== 'POST' || !action) throw new HttpError(405, 'Metode tidak didukung');
    switch (action) {
      case 'message': {
        assertUnlocked(id, 'Chat');
        const b = await body();
        return json(res, 200, { session: withJob(studio.send(id, { text: b.text, attachments: b.attachments })) });
      }
      case 'final':
        return json(res, 201, await studioFinal(id));
      case 'caption':
        return json(res, 200, await studioCaption(id));
      case 'engine': {
        const b = await body();
        return json(res, 200, { session: withJob(studio.switchEngine(id, String(b.instanceId || ''))) });
      }
      case 'model': {
        const b = await body();
        await studio.refreshModels();
        return json(res, 200, { session: withJob(studio.setModel(id, b.model)) });
      }
      case 'stop':
        studio.stop(id);
        return json(res, 200, { ok: true });
      case 'delete':
        assertUnlocked(id, 'Hapus proyek');
        studio.remove(id);
        return json(res, 200, { ok: true });
      case 'upload': {
        assertUnlocked(id, 'Upload');
        const limit = config.studio.maxUploadMb * 1024 * 1024;
        if (Number(req.headers['content-length'] || 0) > limit) throw new HttpError(413, `File maksimal ${config.studio.maxUploadMb} MB`);
        return json(res, 201, await studio.saveUpload(id, url.searchParams.get('name'), req, limit));
      }
      default:
        throw new HttpError(404, 'Aksi tidak dikenal');
    }
  }

  async function jobAction(req, res, id, action) {
    const j = getJobOr404(id);
    const body = req.method === 'POST' ? JSON.parse((await readBody(req, 64 * 1024)) || '{}') : {};
    const today = todayIn(tz);

    switch (action) {
      case 'render': {
        if (j.format === 'studio') throw new HttpError(409, 'Job versi lama (dirender Claude). Buka proyeknya lalu klik Render final lagi.');
        if (!hubStore.requeue(id)) throw new HttpError(409, 'Job tidak bisa dirender ulang (sedang antre/render, atau sudah dijadwalkan/tayang)');
        worker.kick();
        return json(res, 200, { ok: true });
      }
      case 'cancel': {
        if (!worker.cancel(id)) throw new HttpError(409, 'Job tidak sedang antre/render');
        return json(res, 200, { ok: true });
      }
      case 'caption': {
        if (j.queue_status || j.posted_at) throw new HttpError(409, 'Caption tidak bisa diubah setelah dijadwalkan/tayang');
        const caption = String(body.caption ?? '').slice(0, 5000);
        hubStore.setCaption(id, caption);
        return json(res, 200, { ok: true });
      }
      case 'gencaption': {
        if (j.queue_status || j.posted_at) throw new HttpError(409, 'Caption tidak bisa diubah setelah dijadwalkan/tayang');
        const skill = skillOfJob(j);
        if (!skill || !CAPTION_SKILLS.has(skill)) throw new HttpError(400, 'Job ini tidak punya pembuat caption otomatis. Isi caption manual, atau minta Claude di proyeknya.');
        try {
          const cap = await generateCaption(skillsRoot(), skill, j.slug);
          hubStore.setCaption(id, cap.text);
          return json(res, 200, { ok: true, caption: cap.text });
        } catch (err) {
          throw new HttpError(400, `Gagal membuat caption: ${err.message}`);
        }
      }
      case 'publish': {
        requireRendered(j);
        if (store.postedOn(today) && !body.force) {
          return json(res, 409, { error: 'Hari ini sudah ada video yang tayang.', needForce: true });
        }
        let started;
        try {
          started = publisher.publishNow({ chatId: notifyChatId, caption: j.caption, localPath: j.video_path, renderJobId: id });
        } catch (err) {
          throw new HttpError(409, err.message);
        }
        hubStore.setQueue(id, started.item.id);
        started.done.catch((e) => console.error('[hub] publish error:', e.message));
        return json(res, 202, { ok: true, queueId: started.item.id });
      }
      case 'queue': {
        requireRendered(j);
        const existing = store.activeForJob(id);
        if (existing) throw new HttpError(409, `Sudah ada di antrean #${existing.id} (${existing.status})`);
        const { id: queueId, scheduledDate } = store.enqueue(
          { chatId: notifyChatId, caption: j.caption, localPath: j.video_path, renderJobId: id },
          today,
        );
        hubStore.setQueue(id, queueId);
        return json(res, 200, { ok: true, queueId, scheduledDate, label: formatTanggal(scheduledDate), time: config.schedule.publishTime });
      }
      case 'unqueue': {
        if (!j.queue_id || !store.deleteItem(j.queue_id)) throw new HttpError(409, 'Item antrean tidak bisa dibatalkan (sedang diproses/sudah tayang)');
        hubStore.setQueue(id, null);
        return json(res, 200, { ok: true });
      }
      case 'archive': {
        if (!j.posted_at) throw new HttpError(409, 'Arsip hanya untuk video yang sudah tayang');
        if (!driveConfigured()) throw new HttpError(409, 'Google Drive belum dihubungkan (npm run google:login)');
        archiver.archive(id).catch(() => { });
        return json(res, 202, { ok: true });
      }
      case 'delete': {
        if (j.status === 'RENDERING' || j.status === 'QUEUED') throw new HttpError(409, 'Batalkan render dulu');
        if (j.queue_status || j.posted_at) throw new HttpError(409, 'Video yang sudah dijadwalkan/tayang tidak bisa dihapus (gunakan arsip)');
        if (!hubStore.deleteJob(id)) throw new HttpError(409, 'Job tidak bisa dihapus');
        await rm(j.dir, { recursive: true, force: true });
        await rm(thumbPath(id), { force: true });
        return json(res, 200, { ok: true });
      }
      default:
        throw new HttpError(404, 'Aksi tidak dikenal');
    }
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://hub');
    const path = url.pathname;
    const sid = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const session = auth.session(sid);

    if (req.method === 'GET' && path === '/healthz') return json(res, 200, { ok: true });

    // Login JSON (dipanggil gateway api.cemilick.com; cookie hub_sid terpasang di host api.cemilick.com).
    if (req.method === 'POST' && path === '/api/login') {
      if (!sameOrigin(req)) throw new HttpError(403, 'Origin tidak valid');
      const raw = await readBody(req, 4096);
      let token = '';
      const ct = String(req.headers['content-type'] || '');
      if (ct.includes('application/json')) {
        let parsed;
        try {
          parsed = JSON.parse(raw || '{}');
        } catch {
          throw new HttpError(400, 'JSON tidak valid');
        }
        token = typeof parsed?.token === 'string' ? parsed.token : '';
      } else {
        token = new URLSearchParams(raw).get('token') ?? '';
      }
      const ip = clientIp(req);
      const ua = req.headers['user-agent'];
      const r = auth.login(token.trim(), { ip, ua });
      if (!r.ok) {
        if (r.reason === 'blocked') {
          console.warn(`[hub] login diblokir sementara untuk ${ip}`);
          const retryAfter = Math.max(1, Math.ceil((r.retryAfterMs || 60_000) / 1000));
          return json(res, 429, { error: 'Terlalu banyak percobaan gagal. Coba lagi beberapa menit lagi.' }, { 'Retry-After': String(retryAfter) });
        }
        return json(res, 401, { error: 'Token salah atau sudah kedaluwarsa (token berganti tiap hari).' });
      }
      tg(`🔐 Login baru ke Render Hub\nIP: ${ip}\nBrowser: ${String(ua ?? '-').slice(0, 150)}\n\nBukan kamu? Buka Render Hub → "Logout semua sesi", atau kirim /logoutall`);
      const created = auth.session(r.sid);
      return json(res, 200, {
        ok: true,
        session: { expiresAt: created ? sqliteUtcMs(created.expires_at) : 0, createdAt: created ? sqliteUtcMs(created.created_at) : 0 },
      }, { 'Set-Cookie': cookie(r.sid, config.hub.sessionDays * 86400) });
    }

    if (req.method === 'POST' && path === '/api/logout') {
      if (!sameOrigin(req)) throw new HttpError(403, 'Origin tidak valid');
      auth.logout(sid);
      return json(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
    }

    // Cek sesi untuk gateway/UI.
    if (req.method === 'GET' && path === '/api/session') {
      if (!session) throw new HttpError(401, 'Sesi habis, silakan login lagi');
      return json(res, 200, {
        ok: true,
        session: { expiresAt: sqliteUtcMs(session.expires_at), createdAt: sqliteUtcMs(session.created_at) },
      });
    }

    // ---- semua di bawah ini butuh sesi ----
    if (!session) throw new HttpError(401, 'Sesi habis, silakan login lagi');
    if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Origin tidak valid');

    if (req.method === 'GET' && path === '/api/state') {
      return json(res, 200, {
        jobs: hubStore.listJobs().map(jobView),
        rendering: worker.currentId(),
        drive: driveConfigured(),
        postedToday: store.postedOn(todayIn(tz)),
        publishTime: config.schedule.publishTime,
        archiveAfterDays: config.hub.archiveAfterDays,
        session: { expiresAt: sqliteUtcMs(session.expires_at), createdAt: sqliteUtcMs(session.created_at) },
      });
    }
    if (req.method === 'POST' && path === '/api/upload') return handleUpload(req, res);
    if (req.method === 'POST' && path === '/api/logout-all') {
      const n = auth.logoutAll();
      tg(`🔒 Semua sesi Render Hub (${n}) sudah dikeluarkan.`);
      return json(res, 200, { ok: true, count: n }, { 'Set-Cookie': cookie('', 0) });
    }

    if (req.method === 'GET' && path === '/api/insights') {
      return json(res, 200, await getInsights({ refresh: url.searchParams.get('refresh') === '1' }));
    }

    if (path.startsWith('/api/studio/')) {
      if (!studio) throw new HttpError(503, 'Studio tidak aktif');
      try {
        return await studioRoute(req, res, url, path);
      } catch (err) {
        if (err instanceof StudioError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    let m = /^\/media\/(\d+)\.jpg$/.exec(path);
    if (m && req.method === 'GET') return serveThumb(res, getJobOr404(Number(m[1])));

    m = /^\/media\/(\d+)\.mp4$/.exec(path);
    if (m && req.method === 'GET') return serveVideo(req, res, getJobOr404(Number(m[1])));

    m = /^\/api\/jobs\/(\d+)\/log$/.exec(path);
    if (m && req.method === 'GET') {
      const j = getJobOr404(Number(m[1]));
      const file = join(j.dir, 'render.log');
      const text = existsSync(file) ? readFileSync(file, 'utf8').slice(-20000) : '(belum ada log)';
      return send(res, 200, text, { 'Content-Type': 'text/plain; charset=utf-8' });
    }

    m = /^\/api\/jobs\/(\d+)\/(render|cancel|caption|gencaption|publish|queue|unqueue|archive|delete)$/.exec(path);
    if (m && req.method === 'POST') return jobAction(req, res, Number(m[1]), m[2]);

    throw new HttpError(404, 'Tidak ditemukan');
  }

  const server = createServer((req, res) => {
    route(req, res).catch((err) => {
      const status = err.status || (err instanceof SyntaxError ? 400 : 500);
      if (status >= 500) console.error('[hub]', err);
      if (res.headersSent) return res.destroy();
      json(res, status, { error: status >= 500 ? 'Kesalahan server' : err.message });
    });
  });
  server.requestTimeout = 0; // upload zip besar lewat koneksi lambat
  server.headersTimeout = 60_000;
  server.listen(config.hub.port, config.hub.host, () =>
    console.log(`[hub] Render Hub berjalan di http://${config.hub.host}:${config.hub.port}`),
  );
  return server;
}