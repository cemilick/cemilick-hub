import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'sfinal-'));
process.env.TELEGRAM_BOT_TOKEN ||= 'test';
process.env.GROQ_API_KEY ||= 'test';
process.env.HUB_DIR = join(tmp, 'hub');
const { createStore } = await import('../src/store.js');
const { createHubStore } = await import('../src/hub/hubStore.js');
const { createStudioFinal, finalPrompt } = await import('../src/hub/studioFinal.js');

function setup({ running = false, status = 'idle' } = {}) {
  const root = mkdtempSync(join(tmp, 'fbpro-'));
  mkdirSync(join(root, 'contents', 'langit', 'video'), { recursive: true });
  const hub = createHubStore(createStore(':memory:').db);
  const notes = [];
  const sent = [];
  let clock = Date.now();
  const sess = { id: 'sess-1', status, updatedAt: Date.now(), error: null, jobs: [], messages: [] };
  const studio = {
    root,
    send: (id, { text }) => sent.push(text),
    note: (id, text, err) => notes.push({ text, err }),
    findByJob: (jobId) => (sess.jobs.includes(jobId) ? sess.id : null),
    isRunning: () => running,
    get: () => sess,
    stop: () => { running = false; },
  };
  const ctl = createStudioFinal({ hubStore: hub, studio, jobsRoot: join(tmp, 'jobs'), intervalMs: 1e9, now: () => clock });
  return {
    root, hub, notes, sent, sess, ctl,
    setRunning: (v) => { running = v; },
    advance: (ms) => { clock += ms; },
  };
}

test('render final oleh Claude: job RENDERING -> video stabil -> RENDERED + caption', async () => {
  const t = setup({ running: true });
  const job = t.ctl.start('sess-1', { slug: 'langit', title: 'Langit Biru' });
  t.sess.jobs.push(job.id);
  assert.equal(job.status, 'RENDERING');
  assert.equal(job.format, 'studio');
  assert.match(t.sent[0], /HD saja/);
  assert.match(t.sent[0], /JANGAN render 4K/);
  assert.match(finalPrompt('langit'), /contents\/langit\/video\/langit\.mp4/);

  // worker biasa tidak boleh mengambil / me-reset job ini
  assert.equal(t.hub.claimRender(), null);
  assert.deepEqual(t.hub.recoverRendering(), []);

  const dir = join(t.root, 'contents', 'langit', 'video');
  writeFileSync(join(dir, 'langit-preview.mp4'), 'preview'); // preview diabaikan
  writeFileSync(join(dir, 'langit.mp4'), 'final-video');
  writeFileSync(join(t.root, 'contents', 'langit', 'caption.txt'), 'Caption final');

  t.sess.messages.push(
    { id: 1, role: 'user', text: 'Render versi FINAL proyek ini sekarang' },
    { id: 2, role: 'tool', text: 'Menjalankan: Render final HD' },
    { id: 3, role: 'assistant', text: 'Render berjalan, perkiraan 12 menit.' },
  );
  await t.ctl.tick(); // pertama: catat ukuran + salin aktivitas Claude ke log job
  const logText = readFileSync(join(job.dir, 'render.log'), 'utf8');
  assert.match(logText, /langkah: Menjalankan: Render final HD/);
  assert.match(logText, /Claude: Render berjalan/);
  await t.ctl.tick();
  assert.equal(readFileSync(join(job.dir, 'render.log'), 'utf8').match(/langkah:/g).length, 1, 'tidak dicatat dua kali'); 
  assert.equal(t.hub.getJob(job.id).status, 'RENDERING');
  t.setRunning(false);
  t.advance(30_000);
  await t.ctl.tick(); // stabil + Claude selesai -> final
  const done = t.hub.getJob(job.id);
  assert.equal(done.status, 'RENDERED');
  assert.equal(readFileSync(done.video_path, 'utf8'), 'final-video');
  assert.equal(done.caption, 'Caption final');
  assert.match(t.notes.at(-1).text, /masuk Render Final Video sebagai job #/);
});

test('render final oleh Claude: gagal bila Claude error / tidak ada video; bisa dibatalkan', async () => {
  const t = setup({ running: false, status: 'error' });
  t.sess.error = 'kuota habis';
  const job = t.ctl.start('sess-1', { slug: 'langit', title: 'X' });
  t.sess.jobs.push(job.id);
  await t.ctl.tick();
  assert.equal(t.hub.getJob(job.id).status, 'FAILED');
  assert.match(t.hub.getJob(job.id).error, /kuota habis/);
  assert.equal(t.hub.requeue(job.id), false, 'job studio tidak boleh masuk antrean worker');

  const t2 = setup({ running: false });
  const j2 = t2.ctl.start('sess-1', { slug: 'langit', title: 'Y' });
  t2.sess.jobs.push(j2.id);
  await t2.ctl.tick();
  assert.equal(t2.hub.getJob(j2.id).status, 'RENDERING', 'masih ditunggu');
  t2.sess.messages.push({ id: 1, role: 'assistant', text: 'Mau pakai opsi 1 atau 2?' });
  t2.advance(6 * 60_000);
  await t2.ctl.tick();
  assert.match(t2.hub.getJob(j2.id).error, /Balasan terakhir: "Mau pakai opsi 1 atau 2\?"/);

  const t3 = setup({ running: true });
  const j3 = t3.ctl.start('sess-1', { slug: 'langit', title: 'Z' });
  t3.sess.jobs.push(j3.id);
  assert.ok(t3.ctl.cancel(j3.id));
  assert.equal(t3.hub.getJob(j3.id).status, 'CANCELLED');
  assert.ok(existsSync(join(t3.hub.getJob(j3.id).dir, 'render.log')));
});
