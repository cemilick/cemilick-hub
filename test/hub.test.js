import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';

process.env.TELEGRAM_BOT_TOKEN ||= 'test';
process.env.GROQ_API_KEY ||= 'test';
const { createStore } = await import('../src/store.js');
const { createHubStore } = await import('../src/hub/hubStore.js');
const { createAuth } = await import('../src/hub/auth.js');
const { extractBundle, BundleError } = await import('../src/hub/bundle.js');

function setup() {
  const store = createStore(':memory:');
  const hub = createHubStore(store.db);
  return { store, hub };
}

test('token harian: sama dalam satu hari, login sukses membuat sesi', () => {
  const { hub } = setup();
  const rotations = [];
  const auth = createAuth(hub, { timezone: 'Asia/Jakarta', sessionDays: 7, onRotate: (t) => rotations.push(t) });
  const a = auth.checkRotation();
  const b = auth.checkRotation();
  assert.equal(a.token, b.token);
  assert.equal(rotations.length, 1);
  assert.equal(a.token.length, 32);

  const r = auth.login(a.token, { ip: '1.1.1.1', ua: 'x' });
  assert.ok(r.ok);
  const s = auth.session(r.sid);
  assert.ok(s);
  // sesi 7 hari
  const days = (Date.parse(`${s.expires_at}Z`) - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days <= 7);
});

test('token hari sebelumnya tidak berlaku, sesi lama tetap hidup', () => {
  const { hub } = setup();
  const auth = createAuth(hub, { timezone: 'Asia/Jakarta', sessionDays: 7 });
  const { token } = auth.currentToken();
  const { sid } = auth.login(token, { ip: '1.1.1.1' });
  // simulasikan pergantian hari: hapus token hari ini sehingga dibuat token baru
  hub.pruneTokens('9999-12-31');
  const fresh = auth.currentToken();
  assert.notEqual(fresh.token, token);
  assert.equal(auth.login(token, { ip: '2.2.2.2' }).ok, false);
  assert.ok(auth.session(sid), 'sesi yang sudah login tidak ikut hangus');
});

test('rate limit: 5 kali gagal -> diblokir walau token benar', () => {
  const { hub } = setup();
  const auth = createAuth(hub, { timezone: 'Asia/Jakarta', sessionDays: 7 });
  const { token } = auth.currentToken();
  for (let i = 0; i < 4; i++) assert.equal(auth.login('salah', { ip: '3.3.3.3' }).reason, 'invalid');
  assert.equal(auth.login('salah', { ip: '3.3.3.3' }).reason, 'blocked');
  assert.equal(auth.login(token, { ip: '3.3.3.3' }).reason, 'blocked');
  assert.ok(auth.login(token, { ip: '4.4.4.4' }).ok, 'IP lain tidak terdampak');
});

test('logoutAll menghapus semua sesi', () => {
  const { hub } = setup();
  const auth = createAuth(hub, { timezone: 'Asia/Jakarta', sessionDays: 7 });
  const { token } = auth.currentToken();
  const s1 = auth.login(token, { ip: 'a' }).sid;
  const s2 = auth.login(token, { ip: 'b' }).sid;
  assert.equal(auth.logoutAll(), 2);
  assert.equal(auth.session(s1), null);
  assert.equal(auth.session(s2), null);
});

function makeZip(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'hubtest-'));
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) if (content !== undefined) zip.addFile(name, Buffer.from(content));
  const p = join(dir, 'b.zip');
  zip.writeZip(p);
  return { p, dir };
}

const GOOD = {
  'manifest.json': JSON.stringify({ format: 'explain', slug: 'tes-video', title: 'Tes', caption: 'halo' }),
  'project/index.html': '<html></html>',
  'project/src/main.js': '',
  'audio/mix.wav': 'RIFF',
};

test('bundle valid diekstrak', () => {
  const { p, dir } = makeZip(GOOD);
  const m = extractBundle(p, join(dir, 'job'));
  assert.deepEqual(m, { format: 'explain', slug: 'tes-video', title: 'Tes', caption: 'halo' });
  assert.ok(existsSync(join(dir, 'job', 'project', 'src', 'main.js')));
});

test('bundle menolak path traversal, file liar, dan format tak dikenal', () => {
  const evil = makeZip({ ...GOOD, 'project/../../evil.js': 'x' });
  // AdmZip menormalkan nama saat addFile; tulis entri mentah lewat entryName
  const z = new AdmZip(evil.p);
  z.getEntries().forEach((e) => {
    if (e.entryName.includes('evil')) e.entryName = '../evil.js';
  });
  z.writeZip(evil.p);
  assert.throws(() => extractBundle(evil.p, join(evil.dir, 'job')), BundleError);
  assert.equal(existsSync(join(evil.dir, 'evil.js')), false);

  const extra = makeZip({ ...GOOD, 'render.mjs': 'x' });
  assert.throws(() => extractBundle(extra.p, join(extra.dir, 'job')), /di luar struktur/);

  const exe = makeZip({ ...GOOD, 'project/src/run.sh': 'x' });
  assert.throws(() => extractBundle(exe.p, join(exe.dir, 'job')), /tidak diizinkan/);

  const fmt = makeZip({ ...GOOD, 'manifest.json': JSON.stringify({ format: 'horror', slug: 'a' }) });
  assert.throws(() => extractBundle(fmt.p, join(fmt.dir, 'job')), /belum didukung/);

  const noAudio = makeZip({ ...GOOD, 'audio/mix.wav': undefined });
  assert.throws(() => extractBundle(noAudio.p, join(noAudio.dir, 'job')), /mix\.wav/);
});

test('job render: antre -> render -> antrean FB -> tayang -> siap arsip', () => {
  const { store, hub } = setup();
  const job = hub.createJob({ slug: 's', title: 'T', format: 'explain', caption: 'c', dir: '/tmp/x' });
  const claimed = hub.claimRender();
  assert.equal(claimed.id, job.id);
  assert.equal(hub.claimRender(), null, 'hanya satu render sekaligus per klaim');
  hub.setRendered(job.id, { videoPath: '/tmp/x/output.mp4', bytes: 10, duration: 80 });

  const { id: queueId, scheduledDate } = store.enqueue({ chatId: '1', caption: 'c', localPath: '/tmp/x/output.mp4', renderJobId: job.id }, '2026-12-08');
  assert.equal(scheduledDate, '2026-12-08');
  hub.setQueue(job.id, queueId);
  assert.equal(store.activeForJob(job.id).id, queueId);
  assert.equal(hub.getJob(job.id).queue_status, 'PENDING');
  assert.equal(hub.requeue(job.id), false, 'tidak bisa render ulang setelah dijadwalkan');
  assert.equal(hub.deleteJob(job.id), false, 'tidak bisa dihapus setelah dijadwalkan');

  const item = store.claimDue('2026-12-08');
  assert.equal(item.local_path, '/tmp/x/output.mp4');
  store.markPosted(item.id, 'vid1', '2026-12-08');
  hub.setPosted(job.id, 'vid1');

  assert.deepEqual(hub.dueArchive(3), [], 'belum 3 hari');
  assert.deepEqual(hub.dueArchive(0), [job.id]);
  assert.ok(hub.claimArchive(job.id), 'tombol arsip sekarang boleh setelah tayang');
  assert.equal(hub.claimArchive(job.id), null, 'tidak diarsip dua kali bersamaan');
});

test('publish sekarang tercatat sebagai tayang hari ini (scheduler tidak menayangkan lagi)', () => {
  const { store, hub } = setup();
  const job = hub.createJob({ slug: 's', title: 'T', format: 'explain', caption: 'c', dir: '/tmp/x' });
  store.enqueue({ chatId: '1', driveFileId: 'drive', caption: 'lain' }, '2026-12-08');
  const item = store.insertProcessing({ chatId: '1', caption: 'c', localPath: '/x.mp4', renderJobId: job.id }, '2026-12-08');
  assert.equal(item.status, 'PROCESSING');
  store.markPosted(item.id, 'v', '2026-12-08');
  assert.ok(store.postedOn('2026-12-08'));
  assert.equal(store.claimDue('2026-12-08'), null, 'item lain tidak tayang di hari yang sama');
});

test('migrasi kolom fb_queue idempoten', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hubdb-'));
  const p = join(dir, 'bot.db');
  createStore(p).close();
  const s = createStore(p);
  const cols = s.db.prepare('PRAGMA table_info(fb_queue)').all().map((c) => c.name);
  assert.ok(cols.includes('local_path') && cols.includes('render_job_id'));
  s.close();
  assert.ok(readFileSync(p).length > 0);
});
