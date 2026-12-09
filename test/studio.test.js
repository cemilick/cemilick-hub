import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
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
