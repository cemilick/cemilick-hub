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
      const { lines = [], code = 0, stderr = '', delay = 0 } = script(calls.length, prompt) || {};
      setImmediate(() => {
        for (const l of lines) child.stdout.write(`${JSON.stringify(l)}\n`);
        if (stderr) child.stderr.write(stderr);
        child.stdout.end();
        setTimeout(() => child.emit('close', code), delay);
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

const OC = { opencode: { enabled: true, bin: 'opencode', model: 'opencode/big-pickle', listModels: async () => ['opencode/big-pickle', 'anthropic/claude-x', 'openai/gpt-y'] } };
const ocText = (text, sid = 'ses_1') => ({ type: 'text', sessionID: sid, part: { type: 'text', text } });
const ocTool = (tool, input, extra = {}, sid = 'ses_1') => ({ type: 'tool_use', sessionID: sid, part: { type: 'tool', tool, state: { status: 'completed', input, ...extra } } });

test('opencode: mesin utama, event JSON, --session dilanjutkan, aturan Studio lewat config', async () => {
  const root = project();
  mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
  writeFileSync(join(root, '.claude', 'agents', 'horror-producer.md'), '---\nname: horror-producer\ndescription: Babak 2 horor\ntools: Read, Edit, Bash\nmodel: sonnet\n---\n\nKamu produser.\n');
  const { studio, calls, finished } = studioWith(root, (n) => ({
    lines: n === 1
      ? [
        { type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } },
        ocText('Membaca skill.'),
        ocTool('shell', { command: 'ls', description: 'Cek folder' }, { status: 'error', error: 'exit 2' }),
        ocTool('read', { filePath: join(root, 'topics', 'a.json') }),
        { type: 'step_finish', sessionID: 'ses_1', part: { type: 'step-finish', cost: 0.01 } },
        ocText('Preview di `contents/demo/video/demo-preview.mp4`.'),
      ]
      : n === 2 ? [ocText('Revisi selesai.')]
        : [{ type: 'error', sessionID: 'ses_1', error: { type: 'provider.no-route', message: 'Model unavailable: x' } }],
    code: n === 3 ? 1 : 0,
  }), OC);

  assert.deepEqual(studio.instances(), { list: ['opencode', 'akun-a', 'akun-b'], default: 'opencode' });
  await studio.refreshModels();
  assert.deepEqual(studio.provider(), { mode: 'opencode', model: 'opencode/big-pickle', models: ['opencode/big-pickle', 'anthropic/claude-x', 'openai/gpt-y'] });
  // agen Claude disalin sebagai subagent opencode (frontmatter Claude dibuang)
  const agent = readFileSync(join(root, '.opencode', 'agents', 'horror-producer.md'), 'utf8');
  assert.match(agent, /mode: subagent/);
  assert.match(agent, /description: "Babak 2 horor"/);
  assert.doesNotMatch(agent, /tools:|model:/);
  assert.match(agent, /Kamu produser\./);

  const created = studio.create({ skill: 'explain-video', idea: 'Cara kerja tol' });
  await until(() => !studio.isRunning(created.id));
  const c = calls[0];
  assert.equal(c.bin, 'opencode');
  assert.deepEqual(c.args.slice(0, 4), ['run', '--format', 'json', '--auto']);
  assert.ok(c.args.includes('--model') && c.args.includes('opencode/big-pickle'));
  assert.ok(!c.args.includes('--session'));
  const cfg = JSON.parse(c.opts.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(cfg.permission.question, 'deny');
  const rules = readFileSync(cfg.instructions[0], 'utf8');
  assert.match(rules, /Render final SELALU HD/);
  assert.match(rules, /subagent/);
  assert.match(c.prompt, /skill `explain-video`/);

  let s = studio.get(created.id);
  assert.equal(s.status, 'idle');
  assert.equal(s.provider, 'opencode');
  assert.deepEqual(s.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.equal(s.messages[2].text, 'Menjalankan: Cek folder');
  assert.equal(s.messages[2].error, 'exit 2');
  assert.equal(s.messages[3].text, 'Membaca topics/a.json');
  assert.equal(s.costUsd, 0.01);
  assert.deepEqual(finished[0].newFiles, ['contents/demo/video/demo-preview.mp4']);

  studio.send(created.id, { text: 'Pakai opsi 2' });
  await until(() => !studio.isRunning(created.id));
  const i = calls[1].args.indexOf('--session');
  assert.equal(calls[1].args[i + 1], 'ses_1', 'percakapan opencode dilanjutkan');
  assert.equal(calls[1].prompt, 'Pakai opsi 2');
  // balasan tanpa tool -> catatan sekali
  assert.match(studio.get(created.id).messages.at(-1).text, /tidak menjalankan tool apa pun/);

  studio.send(created.id, { text: 'lagi' });
  await until(() => !studio.isRunning(created.id));
  s = studio.get(created.id);
  assert.equal(s.status, 'error');
  assert.match(s.messages.at(-1).text, /Model unavailable: x/);
});

test('pindah mesin: opencode <-> akun Claude memakai sesi baru + ringkasan; antar akun Claude transkrip disalin', async () => {
  const root = project();
  const { studio, calls } = studioWith(root, (n, prompt) => (calls.at(-1).bin === 'opencode'
    ? { lines: [ocText(n === 1 ? 'Naskah siap di `contents/demo/video/demo-preview.mp4`.' : 'oke', `ses_${n}`)] }
    : { lines: [{ type: 'system', subtype: 'init' }, { type: 'result', subtype: 'success', result: 'ok' }] }), OC);
  const s = studio.create({ skill: 'explain-video', idea: 'Macet di opencode' });
  await until(() => !studio.isRunning(s.id));

  assert.throws(() => studio.switchEngine(s.id, 'akun-zzz'), /tidak tersedia/);
  let v = studio.switchEngine(s.id, 'akun-a');
  assert.equal(v.instanceId, 'akun-a');
  assert.equal(v.provider, 'langganan');
  assert.match(v.messages.at(-1).text, /opencode.*→ akun Claude akun-a.*ringkasan/);

  studio.send(s.id, { text: 'lanjutkan' });
  await until(() => !studio.isRunning(s.id));
  let c = calls.at(-1);
  assert.equal(c.bin, 'claude');
  const sid = c.args[c.args.indexOf('--session-id') + 1];
  assert.notEqual(sid, s.id, 'sesi Claude baru, bukan transkrip lama');
  assert.match(c.prompt, /skill `explain-video`/);
  assert.match(c.prompt, /Riwayat chat sejauh ini[\s\S]*Naskah siap/);
  assert.match(c.prompt, /contents\/demo\/video\/demo-preview\.mp4/);
  assert.match(c.prompt, /Pesan terbaru user:\nlanjutkan$/);
  assert.equal(c.prompt.match(/lanjutkan/g).length, 1, 'pesan terbaru tidak terulang di ringkasan');

  studio.send(s.id, { text: 'revisi' });
  await until(() => !studio.isRunning(s.id));
  c = calls.at(-1);
  assert.equal(c.args[c.args.indexOf('--resume') + 1], sid);
  assert.equal(c.prompt, 'revisi');

  // antar akun Claude: transkrip disalin, --resume tetap jalan
  const proj = join(root, 'akun-a', 'projects', 'E--proj');
  mkdirSync(join(proj, sid), { recursive: true });
  writeFileSync(join(proj, `${sid}.jsonl`), '{"riwayat":1}');
  v = studio.switchEngine(s.id, 'akun-b');
  assert.match(v.messages.at(-1).text, /Riwayat percakapan ikut dipindah/);
  assert.equal(readFileSync(join(root, 'akun-b', 'projects', 'E--proj', `${sid}.jsonl`), 'utf8'), '{"riwayat":1}');
  studio.send(s.id, { text: 'lanjut' });
  await until(() => !studio.isRunning(s.id));
  assert.equal(calls.at(-1).args[calls.at(-1).args.indexOf('--resume') + 1], sid);

  // kembali ke opencode: sesi opencode baru (yang lama usang) + ringkasan
  studio.switchEngine(s.id, 'opencode');
  studio.send(s.id, { text: 'terusin' });
  await until(() => !studio.isRunning(s.id));
  c = calls.at(-1);
  assert.equal(c.bin, 'opencode');
  assert.ok(!c.args.includes('--session'));
  assert.match(c.prompt, /Riwayat chat sejauh ini/);
});

test('proyek gateway (claudespro) lama dipindah ke opencode saat Hub start; tanpa mesin: error jelas', async () => {
  const root = project();
  const dataDir = join(root, '.hub-studio');
  mkdirSync(dataDir, { recursive: true });
  const id = '11111111-2222-4333-8444-555555555555';
  writeFileSync(join(dataDir, `${id}.json`), JSON.stringify({
    id, skill: 'explain-video', idea: 'Lama', title: 'Lama', instanceId: 'gateway', started: true, status: 'idle',
    createdAt: 1, updatedAt: 1, messages: [{ id: 1, role: 'user', text: 'Lama' }, { id: 2, role: 'assistant', text: 'Naskah lama' }], files: [], seq: 2,
  }));
  const { studio, calls } = studioWith(root, () => ({ lines: [ocText('ok')] }), OC);
  const v = studio.get(id);
  assert.equal(v.instanceId, 'opencode');
  assert.match(v.messages.at(-1).text, /claudespro sudah dihapus/);
  studio.send(id, { text: 'lanjutkan' });
  await until(() => !studio.isRunning(id));
  assert.equal(calls[0].bin, 'opencode');
  assert.match(calls[0].prompt, /Naskah lama/);

  const none = studioWith(project(), () => ({}), { instances: () => [], instanceDir: () => null }).studio;
  assert.throws(() => none.create({ skill: 'explain-video', idea: 'x' }), /Belum ada mesin AI/);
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

test('opencode: model bisa dipilih per proyek dari room chat', async () => {
  const root = project();
  const { studio, calls } = studioWith(root, (n) => ({ lines: [ocText('ok', 'ses_9')] }), OC);
  await studio.refreshModels();
  const s = studio.create({ skill: 'explain-video', idea: 'Model' });
  await until(() => !studio.isRunning(s.id));
  const modelArg = (c) => c.args[c.args.indexOf('--model') + 1];
  assert.equal(modelArg(calls[0]), 'opencode/big-pickle', 'default server');
  assert.equal(studio.get(s.id).model, 'opencode/big-pickle');

  assert.throws(() => studio.setModel(s.id, 'tidak/ada'), /tidak tersedia/);
  assert.throws(() => studio.setModel(s.id, 'bukan model'), /tidak tersedia/);
  const v = studio.setModel(s.id, 'anthropic/claude-x');
  assert.equal(v.model, 'anthropic/claude-x');
  assert.match(v.messages.at(-1).text, /Model diganti: opencode\/big-pickle → anthropic\/claude-x/);

  studio.send(s.id, { text: 'lanjut' });
  await until(() => !studio.isRunning(s.id));
  const c = calls.at(-1);
  assert.equal(modelArg(c), 'anthropic/claude-x');
  assert.equal(c.args[c.args.indexOf('--session') + 1], 'ses_9', 'percakapan tetap dilanjutkan');

  // kembali ke default; tersimpan setelah Hub restart
  studio.setModel(s.id, 'openai/gpt-y');
  const again = studioWith(root, () => ({}), OC).studio;
  assert.equal(again.get(s.id).model, 'openai/gpt-y');
  assert.equal(studio.setModel(s.id, '').model, 'opencode/big-pickle');

  // akun Claude: tidak ada pilihan model opencode
  studio.switchEngine(s.id, 'akun-a');
  assert.equal(studio.get(s.id).model, null);
  assert.throws(() => studio.setModel(s.id, 'openai/gpt-y'), /hanya untuk mesin opencode/);
});

test('opencode: langkah subagent di latar tetap tampil di chat (dibaca dari sesi anak)', async () => {
  const root = project();
  const exported = [];
  const tool = (id, name, input, extra = {}) => ({ type: 'tool', id, name, state: { status: 'completed', input, ...extra } });
  const sessions = {
    ses_child: {
      messages: [
        { type: 'assistant', content: [{ type: 'reasoning', text: 'mikir' }, tool('a1', 'shell', { command: 'python horror.py --stage build', description: 'Build lantern' })] },
        { type: 'assistant', content: [tool('a2', 'write', { path: join(root, 'contents', 'x', 'shots.js') }), tool('a3', 'shell', { command: 'render' }, { status: 'error', error: 'exit 1' })] },
        { type: 'assistant', content: [tool('a4', 'subagent', { agent: 'general', prompt: 'cek' }, { metadata: { sessionID: 'ses_grand' } })] },
        { type: 'idle', outcome: 'succeeded' },
      ],
    },
    ses_grand: { messages: [{ type: 'assistant', content: [tool('b1', 'read', { path: join(root, 'topics', 'x.json') })] }, { type: 'idle' }] },
  };
  const { studio } = studioWith(root, () => ({
    lines: [
      { type: 'step_start', sessionID: 'ses_main', part: {} },
      ocTool('subagent', { agent: 'horror-producer', description: 'Produksi' }, { metadata: { metadata: { sessionID: 'ses_child', status: 'running' } } }, 'ses_main'),
      { type: 'background_wait', sessionID: 'ses_main', jobs: [{ id: 'ses_child', kind: 'subagent' }] },
    ],
    delay: 150,
  }), {
    subPollMs: 20,
    opencode: { ...OC.opencode, exportSession: async (sid) => { exported.push(sid); return sessions[sid] || null; } },
  });
  const s = studio.create({ skill: 'explain-video', idea: 'Horor' });
  await until(() => !studio.isRunning(s.id));
  const tools = studio.get(s.id).messages.filter((m) => m.role === 'tool');
  assert.deepEqual(tools.map((m) => m.text), [
    'Agen horror-producer: Produksi',
    '↳ horror-producer: Menjalankan: Build lantern',
    '↳ horror-producer: Menulis contents/x/shots.js',
    '↳ horror-producer: Menjalankan: render',
    '↳ horror-producer: Agen general: cek',
    '↳ general: Membaca topics/x.json',
  ]);
  assert.equal(tools[3].error, 'exit 1');
  // sesi yang sudah idle tidak dibaca ulang terus-menerus
  assert.ok(exported.filter((x) => x === 'ses_child').length <= 2, `export berulang: ${exported.join(',')}`);
});
