import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';

const { createStudio, readSkills, safeProjectPath, mentionedPaths, summarizeTool } = await import('../src/hub/studio.js');

function project() {
  const root = mkdtempSync(join(tmpdir(), 'fbpro-'));
  for (const [id, desc] of [['rani-reno-video', 'Video Rani Reno'], ['explain-video', 'Explainer &gt; 3D'], ['custom-skill', 'Skill lain']]) {
    mkdirSync(join(root, '.claude', 'skills', id), { recursive: true });
    writeFileSync(join(root, '.claude', 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: ${desc}\n---\n# ${id}\n`);
  }
  mkdirSync(join(root, '.claude', 'skills', 'tanpa-skillmd'), { recursive: true });
  mkdirSync(join(root, 'contents', 'demo', 'video'), { recursive: true });
  writeFileSync(join(root, 'contents', 'demo', 'video', 'demo-preview.mp4'), 'fake');
  return root;
}

/** spawn palsu: memutar baris stream-json lalu keluar dengan kode tertentu */
function fakeSpawn(script, calls) {
  return (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.pid = 0;
    let prompt = '';
    child.stdin.on('data', (c) => (prompt += c));
    child.stdin.on('end', () => {
      calls.push({ bin, args, opts, prompt });
      const { lines = [], code = 0, stderr = '' } = script(calls.length, prompt) || {};
      setImmediate(() => {
        for (const l of lines) child.stdout.write(`${JSON.stringify(l)}\n`);
        if (stderr) child.stderr.write(stderr);
        child.stdout.end();
        setImmediate(() => child.emit('close', code));
      });
    });
    return child;
  };
}

const until = async (fn, ms = 2000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

function studioWith(root, script, extra = {}) {
  const calls = [];
  const finished = [];
  const studio = createStudio({
    root,
    dataDir: join(root, '.hub-studio'),
    spawn: fakeSpawn(script, calls),
    claudeBin: 'claude',
    instances: () => ['akun-a', 'akun-b'],
    instanceDir: (id) => (['akun-a', 'akun-b'].includes(id) ? join(root, id) : null),
    onFinish: (s, info) => finished.push(info),
    ...extra,
  });
  return { studio, calls, finished };
}

test('readSkills: hanya folder dengan SKILL.md, urutan skill dikenal dulu', () => {
  const root = project();
  const skills = readSkills(root);
  assert.deepEqual(skills.map((s) => s.id), ['rani-reno-video', 'explain-video', 'custom-skill']);
  assert.equal(skills[0].label, 'Video Rani & Reno');
  assert.deepEqual(skills[0].audio, ['rani.wav', 'reno.wav']);
  assert.equal(skills[1].description, 'Explainer > 3D');
  assert.equal(skills[2].label, 'custom-skill'); // skill tak dikenal tetap muncul
});

test('safeProjectPath menolak path di luar folder yang diizinkan', () => {
  const root = project();
  assert.ok(safeProjectPath(root, 'contents/demo/video/demo-preview.mp4'));
  assert.equal(safeProjectPath(root, '../etc/passwd'), null);
  assert.equal(safeProjectPath(root, 'contents/../../x'), null);
  assert.equal(safeProjectPath(root, '.env'), null);
  assert.equal(safeProjectPath(root, '.claude/skills/x/SKILL.md'), null);
  assert.equal(safeProjectPath(root, '/etc/passwd'), null);
  assert.equal(safeProjectPath(root, 'contents//x'), null);
});

test('mentionedPaths dan summarizeTool', () => {
  assert.deepEqual(
    mentionedPaths('Naskah: `contents/a/naskah/narasi.txt`. Preview di contents/a/video/a-preview.mp4, lalu `contents/<slug>/x`.'),
    ['contents/a/naskah/narasi.txt', 'contents/a/video/a-preview.mp4'],
  );
  assert.equal(summarizeTool('Bash', { command: 'ls', description: 'Cek folder' }), 'Menjalankan: Cek folder');
  assert.equal(summarizeTool('Read', { file_path: '/r/topics/a.json' }, '/r'), 'Membaca topics/a.json');
});

test('proyek baru: memakai skill, --session-id, lalu --resume; file hasil terdeteksi', async () => {
  const root = project();
  const { studio, calls, finished } = studioWith(root, (n) => ({
    lines: n === 1
      ? [
        { type: 'system', subtype: 'init', session_id: 'x' },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Membaca skill.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { description: 'Validasi topik' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'ERR baris 3' }] } },
        { type: 'assistant', parent_tool_use_id: 't9', message: { content: [{ type: 'text', text: 'teks subagen (disembunyikan)' }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text: 'Naskah siap di `contents/demo/video/demo-preview.mp4`. Pilih 1 atau 2.' }] } },
        { type: 'result', subtype: 'success', is_error: false, result: 'x', total_cost_usd: 0.12 },
      ]
      : [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Revisi selesai.' }] } }, { type: 'result', subtype: 'success', result: 'Revisi selesai.' }],
  }));

  const created = studio.create({ skill: 'rani-reno-video', idea: 'Kenapa langit biru?' });
  assert.equal(created.status, 'running');
  assert.equal(created.instanceId, 'akun-a');
  await until(() => !studio.isRunning(created.id));

  const first = calls[0];
  assert.ok(first.args.includes('--session-id') && first.args.includes(created.id));
  assert.ok(!first.args.includes('--resume'));
  assert.equal(first.opts.cwd, root);
  assert.equal(first.opts.env.CLAUDE_CONFIG_DIR, join(root, 'akun-a'));
  assert.match(first.prompt, /skill `rani-reno-video`/);
  assert.match(first.prompt, /Kenapa langit biru\?/);

  let s = studio.get(created.id);
  assert.equal(s.status, 'idle');
  assert.deepEqual(s.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(s.messages[2].error, 'ERR baris 3');
  assert.ok(!JSON.stringify(s.messages).includes('subagen'));
  assert.deepEqual(s.files.map((f) => f.path), ['contents/demo/video/demo-preview.mp4']);
  assert.equal(s.costUsd, 0.12);
  assert.deepEqual(finished[0].newFiles, ['contents/demo/video/demo-preview.mp4']);

  studio.send(created.id, { text: 'Pakai opsi 2' });
  await until(() => !studio.isRunning(created.id));
  assert.ok(calls[1].args.includes('--resume'));
  assert.equal(calls[1].prompt, 'Pakai opsi 2');
  s = studio.get(created.id);
  assert.equal(s.messages.at(-1).text, 'Revisi selesai.');

  // tersimpan di disk dan dimuat ulang
  const again = studioWith(root, () => ({})).studio;
  assert.equal(again.get(created.id).messages.length, s.messages.length);
});

test('upload audio masuk ke inbox/<id>/ dan dilampirkan ke prompt', async () => {
  const root = project();
  const { studio, calls } = studioWith(root, () => ({ lines: [{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', result: 'ok' }] }));
  const s = studio.create({ skill: 'explain-video', idea: 'Microwave' });
  await until(() => !studio.isRunning(s.id));

  await assert.rejects(studio.saveUpload(s.id, 'x.exe', Readable.from([Buffer.from('a')]), 1e6), /Hanya file audio/);
  await assert.rejects(studio.saveUpload(s.id, 'big.wav', Readable.from([Buffer.alloc(20)]), 10), /maksimal/);
  const up = await studio.saveUpload(s.id, '../../narasi final.wav', Readable.from([Buffer.from('RIFF')]), 1e6);
  assert.equal(up.path, `inbox/${s.id}/narasi_final.wav`);
  assert.ok(existsSync(join(root, up.path)));
  assert.equal(readFileSync(join(root, up.path), 'utf8'), 'RIFF');

  studio.send(s.id, { text: '', attachments: [up.path, 'inbox/lain/x.wav', '../.env'] });
  await until(() => !studio.isRunning(s.id));
  const prompt = calls.at(-1).prompt;
  assert.match(prompt, /Ini audionya/);
  assert.match(prompt, new RegExp(`- inbox/${s.id}/narasi_final\\.wav`));
  assert.ok(!prompt.includes('inbox/lain') && !prompt.includes('.env'));
});

test('error dari Claude dan blokir hook tampil di chat; status error', async () => {
  const root = project();
  const { studio } = studioWith(root, () => ({
    lines: [
      { type: 'system', subtype: 'informational', content: 'UserPromptSubmit operation blocked by hook' },
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Gagal login' },
    ],
    code: 1,
  }));
  const s = studio.create({ skill: 'explain-video', idea: 'Kulkas' });
  await until(() => !studio.isRunning(s.id));
  const v = studio.get(s.id);
  assert.equal(v.status, 'error');
  assert.equal(v.error, 'Gagal login');
  assert.ok(v.messages.some((m) => m.role === 'system' && /blocked by hook/.test(m.text)));
  // sesi belum pernah init -> pesan berikutnya tetap --session-id, bukan --resume
});

test('validasi: skill tak dikenal, ide kosong, kirim saat masih berjalan, batas proyek berjalan', async () => {
  const root = project();
  let release;
  const gate = new Promise((r) => (release = r));
  const calls = [];
  const studio = createStudio({
    root,
    dataDir: join(root, '.hub-studio'),
    instances: () => ['akun-a'],
    instanceDir: () => root,
    maxRunning: 1,
    spawn: (bin, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.resume();
      calls.push(args);
      gate.then(() => {
        child.stdout.end();
        child.emit('close', 0);
      });
      return child;
    },
  });
  assert.throws(() => studio.create({ skill: 'tidak-ada', idea: 'x' }), /tidak dikenal/);
  assert.throws(() => studio.create({ skill: 'explain-video', idea: '  ' }), /kosong/);
  const a = studio.create({ skill: 'explain-video', idea: 'A' });
  assert.throws(() => studio.send(a.id, { text: 'lagi' }), /masih mengerjakan/);
  const b = studio.create({ skill: 'explain-video', idea: 'B' });
  assert.equal(b.status, 'error'); // batas 1 proyek berjalan
  assert.match(b.error, /Tunggu/);
  assert.throws(() => studio.remove(a.id), /Hentikan dulu/);
  release();
  await until(() => !studio.isRunning(a.id));
  studio.remove(a.id);
  assert.throws(() => studio.get(a.id), /tidak ditemukan/);
});

test('render final: slug, flag hub/preview, markFinal tersimpan', async () => {
  const root = project();
  const { studio } = studioWith(root, () => ({
    lines: [{ type: 'assistant', message: { content: [{ type: 'text', text: 'Preview: `contents/demo/video/demo-preview.mp4`' }] } }, { type: 'result', subtype: 'success', result: 'ok' }],
  }));
  const ex = studio.create({ skill: 'explain-video', idea: 'Microwave' });
  await until(() => !studio.isRunning(ex.id));
  assert.deepEqual(studio.get(ex.id).final, { slug: 'demo', hub: true, preview: true, caption: null, jobId: null });

  const s = studio.markFinal(ex.id, { jobId: 7, text: 'masuk antrean job #7' });
  assert.equal(s.final.jobId, 7);
  assert.equal(s.messages.at(-1).text, 'masuk antrean job #7');
  assert.equal(studio.findByJob(7), ex.id);
  studio.note(ex.id, 'catatan hub', true);
  assert.equal(studio.get(ex.id).messages.at(-1).error, true);
  const again = studioWith(root, () => ({})).studio;
  assert.equal(again.get(ex.id).final.jobId, 7);

  const rr = studio.create({ skill: 'rani-reno-video', idea: 'Langit' });
  await until(() => !studio.isRunning(rr.id));
  assert.equal(studio.get(rr.id).final.hub, false);
});

test('gateway: env ANTHROPIC_*, kunci tidak bocor ke UI, sesi lama tetap di folder akunnya', async () => {
  const root = project();
  const ok = () => ({ lines: [{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', result: 'ok' }] });
  // 1) proyek lama dibuat saat masih memakai langganan
  const before = studioWith(root, ok).studio;
  const old = before.create({ skill: 'explain-video', idea: 'Proyek lama' });
  await until(() => !before.isRunning(old.id));

  // 2) Hub restart dengan gateway aktif
  process.env.ANTHROPIC_AUTH_TOKEN = 'oauth-lama';
  const gw = { baseUrl: 'https://gw.example', apiKey: 'cr-live-RAHASIA', smallModel: 'claude-haiku-x', tools: 'native' };
  const { studio, calls } = studioWith(root, ok, { gateway: gw, model: 'claude-sonnet-x' });
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  assert.equal(studio.get(old.id).messages.length, before.get(old.id).messages.length, 'riwayat lama termuat');

  studio.send(old.id, { text: 'lanjut' });
  await until(() => !studio.isRunning(old.id));
  const o = calls[0];
  assert.ok(o.args.includes('--resume'), 'sesi lama dilanjutkan, bukan dibuat ulang');
  assert.equal(o.opts.env.CLAUDE_CONFIG_DIR, join(root, 'akun-a'), 'transkrip lama dicari di folder akun yang sama');
  assert.equal(o.opts.env.ANTHROPIC_BASE_URL, undefined, 'proyek berakun langganan tetap memakai Claude asli');
  assert.equal(studio.get(old.id).provider, 'langganan');

  // proyek baru: default gateway (akun virtual pertama di daftar)
  assert.deepEqual(studio.instances(), { list: ['gateway', 'akun-a', 'akun-b'], default: 'gateway' });
  process.env.ANTHROPIC_AUTH_TOKEN = 'oauth-lama';
  const neu = studio.create({ skill: 'explain-video', idea: 'Proyek baru' });
  await until(() => !studio.isRunning(neu.id));
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  const c = calls[1];
  assert.equal(c.opts.env.CLAUDE_CONFIG_DIR, join(root, '.hub-studio', 'claude-config'));
  assert.equal(c.opts.env.ANTHROPIC_BASE_URL, 'https://gw.example');
  assert.equal(c.opts.env.ANTHROPIC_API_KEY, 'cr-live-RAHASIA');
  assert.equal(c.opts.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'claude-haiku-x');
  assert.equal(c.opts.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.ok(!c.args.includes('--model'), 'mode gateway: model lewat env, bukan alias --model');
  assert.equal(c.opts.env.ANTHROPIC_MODEL, 'claude-sonnet-x');
  assert.equal(c.opts.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'claude-sonnet-x', 'agent skill "model: sonnet" diarahkan ke ID gateway');
  assert.equal(c.opts.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-sonnet-x');
  assert.equal(c.opts.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, '1', 'header beta dimatikan agar tool tidak dibuang gateway');
  // balasan tanpa tool apa pun di mode gateway -> catatan diagnosa sekali
  assert.match(studio.get(neu.id).messages.at(-1).text, /tidak menjalankan tool apa pun.*studio:check/);
  assert.doesNotMatch(studio.get(old.id).messages.at(-1).text, /tidak menjalankan tool/, 'catatan gateway tidak untuk Claude asli');

  const ui = JSON.stringify([studio.get(neu.id), studio.list(), studio.provider(), studio.instances()]);
  assert.ok(!ui.includes('RAHASIA'), 'API key tidak boleh terkirim ke browser');
  assert.deepEqual(studio.provider(), { mode: 'gateway', host: 'gw.example', model: 'claude-sonnet-x', tools: 'native' });
  assert.equal(studio.get(neu.id).provider, 'gw.example');
});

test('pindah mesin: gateway -> akun Claude asli, transkrip ikut disalin agar --resume tetap jalan', async () => {
  const root = project();
  const ok = () => ({ lines: [{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', result: 'ok' }] });
  const { studio, calls } = studioWith(root, ok, { gateway: { baseUrl: 'https://gw.example', apiKey: 'k', tools: 'native' }, model: 'm-gw' });
  const s = studio.create({ skill: 'explain-video', idea: 'Macet di gateway' });
  await until(() => !studio.isRunning(s.id));
  // transkrip Claude Code palsu di folder config gateway
  const proj = join(root, '.hub-studio', 'claude-config', 'projects', 'E--proj');
  mkdirSync(join(proj, s.id), { recursive: true });
  writeFileSync(join(proj, `${s.id}.jsonl`), '{"riwayat":1}');
  writeFileSync(join(proj, s.id, 'agent.jsonl'), '{}');

  assert.throws(() => studio.switchEngine(s.id, 'akun-zzz'), /tidak tersedia/);
  const v = studio.switchEngine(s.id, 'akun-a');
  assert.equal(v.instanceId, 'akun-a');
  assert.equal(v.provider, 'langganan');
  assert.match(v.messages.at(-1).text, /Mesin proyek diganti.*akun Claude akun-a.*Riwayat percakapan ikut dipindah/);
  assert.equal(readFileSync(join(root, 'akun-a', 'projects', 'E--proj', `${s.id}.jsonl`), 'utf8'), '{"riwayat":1}');
  assert.ok(existsSync(join(root, 'akun-a', 'projects', 'E--proj', s.id, 'agent.jsonl')));

  studio.send(s.id, { text: 'lanjutkan' });
  await until(() => !studio.isRunning(s.id));
  const c = calls.at(-1);
  assert.ok(c.args.includes('--resume'));
  assert.equal(c.opts.env.CLAUDE_CONFIG_DIR, join(root, 'akun-a'));
  assert.equal(c.opts.env.ANTHROPIC_BASE_URL, undefined, 'Claude asli: tanpa gateway');
  assert.ok(!c.args.includes('--model'), 'ID model gateway tidak dipakai untuk Claude asli');

  // transkrip tidak ada -> mulai sesi Claude baru (--session-id), file proyek tetap
  rmSync(join(root, 'akun-a', 'projects'), { recursive: true, force: true });
  const v2 = studio.switchEngine(s.id, 'akun-b');
  assert.match(v2.messages.at(-1).text, /tidak ditemukan/);
  studio.send(s.id, { text: 'lanjutkan' });
  await until(() => !studio.isRunning(s.id));
  assert.ok(calls.at(-1).args.includes('--session-id'));
});

test('gateway tanpa akun langganan: proyek baru memakai folder config sendiri', async () => {
  const root = project();
  const { studio, calls } = studioWith(root, () => ({ lines: [{ type: 'result', subtype: 'success', result: 'ok' }] }), {
    gateway: { baseUrl: 'https://gw.example', apiKey: 'k' },
    instances: () => [],
    instanceDir: () => null,
  });
  await studio.ready();
  const s = studio.create({ skill: 'explain-video', idea: 'Baru' });
  await until(() => !studio.isRunning(s.id));
  assert.equal(s.instanceId, 'gateway');
  assert.equal(calls[0].opts.env.CLAUDE_CONFIG_DIR, join(root, '.hub-studio', 'claude-config'));
  // tanpa gateway dan tanpa akun: error jelas
  const none = studioWith(root, () => ({}), { instances: () => [], instanceDir: () => null }).studio;
  assert.throws(() => none.create({ skill: 'explain-video', idea: 'x' }), /STUDIO_BASE_URL/);
});

test('backup harian riwayat Studio: disalin sekali per hari, simpan N hari terakhir', async () => {
  const { backupSessions } = await import('../src/hub/studio.js');
  const root = mkdtempSync(join(tmpdir(), 'bak-'));
  const data = join(root, 'studio');
  const bak = join(root, 'studio-backups');
  mkdirSync(data);
  writeFileSync(join(data, 'a.json'), '{"id":"a"}');
  for (const d of ['2026-01-01', '2026-01-02', '2026-01-03']) mkdirSync(join(bak, d), { recursive: true });
  const target = backupSessions(data, bak, 2);
  assert.equal(readFileSync(join(target, 'a.json'), 'utf8'), '{"id":"a"}');
  writeFileSync(join(data, 'a.json'), '{"id":"a","baru":1}');
  backupSessions(data, bak, 2); // hari yang sama: tidak menimpa salinan pagi
  assert.equal(readFileSync(join(target, 'a.json'), 'utf8'), '{"id":"a"}');
  const { readdirSync } = await import('node:fs');
  assert.equal(readdirSync(bak).length, 2);
  assert.ok(existsSync(join(data, 'a.json')), 'file asli tidak disentuh');
});

test('gateway mode xml: Claude Code lewat proxy lokal, kunci gateway tidak masuk ke proses Claude', async () => {
  const root = project();
  const ok = () => ({ lines: [{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', result: 'ok' }] });
  const gw = { baseUrl: 'https://gw.example', apiKey: 'cr-live-RAHASIA', tools: 'xml' };
  const { studio, calls } = studioWith(root, ok, { gateway: gw, model: 'claude-sonnet-x' });
  await studio.ready();
  const s = studio.create({ skill: 'explain-video', idea: 'Lewat proxy' });
  await until(() => !studio.isRunning(s.id));
  const env = calls[0].opts.env;
  assert.match(env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(env.ANTHROPIC_API_KEY, /^local-/);
  assert.ok(!JSON.stringify(env).includes('RAHASIA'), 'kunci asli hanya di proxy');
  assert.equal(studio.provider().tools, 'xml');
  studio.stopAll();
});
