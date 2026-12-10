import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'skillr-'));
process.env.TELEGRAM_BOT_TOKEN ||= 'test';
process.env.GROQ_API_KEY ||= 'test';
process.env.HUB_DIR = join(tmp, 'hub');
const { finalPlan, renderSkillJob, SkillRenderError, zachProject } = await import('../src/hub/skillRender.js');

function fbpro() {
  const root = mkdtempSync(join(tmp, 'fbpro-'));
  mkdirSync(join(root, 'topics'), { recursive: true });
  mkdirSync(join(root, 'contents', 'sumur', 'video'), { recursive: true });
  return root;
}

test('finalPlan: skrip skill --stage render tanpa --4k; error jelas bila proyek belum siap', () => {
  const root = fbpro();
  assert.throws(() => finalPlan(root, 'horror-lantern', 'sumur'), SkillRenderError);
  assert.throws(() => finalPlan(root, 'horror-lantern', '../etc'), /Slug tidak valid/);
  assert.throws(() => finalPlan(root, 'skill-asing', 'sumur'), /belum punya skrip/);
  writeFileSync(join(root, 'topics', 'sumur.json'), '{}');
  for (const skill of ['horror-lantern', 'pixel-series', 'rani-reno-video']) {
    const { steps, out } = finalPlan(root, skill, 'sumur');
    assert.equal(steps.length, 1);
    assert.deepEqual(steps[0].args.slice(-3), [join('topics', 'sumur.json'), '--stage', 'render']);
    assert.ok(!steps[0].args.includes('--4k'));
    assert.ok(out.endsWith(join('contents', 'sumur', 'video', 'sumur.mp4')));
  }
  // zach-d-films: proyek render.mjs + audio/vo.wav di dalam contents/<slug>/
  assert.throws(() => finalPlan(root, 'zach-d-films', 'sumur'), /tidak ditemukan/);
  // tata letak Studio: contents/<slug>/3d/render.mjs + contents/<slug>/audio/vo.wav
  const proj = join(root, 'contents', 'sumur', '3d');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 'render.mjs'), '');
  assert.throws(() => finalPlan(root, 'zach-d-films', 'sumur'), /audio\/vo\.wav tidak ditemukan/);
  mkdirSync(join(root, 'contents', 'sumur', 'audio'), { recursive: true });
  writeFileSync(join(root, 'contents', 'sumur', 'audio', 'vo.wav'), '');
  assert.deepEqual(zachProject(root, 'sumur'), { proj, voice: join(root, 'contents', 'sumur', 'audio', 'vo.wav'), missing: [] });
  // vo.wav di dalam proyek lebih diutamakan
  mkdirSync(join(proj, 'audio'), { recursive: true });
  writeFileSync(join(proj, 'audio', 'vo.wav'), '');
  assert.equal(zachProject(root, 'sumur').voice, join(proj, 'audio', 'vo.wav'));
  const z = finalPlan(root, 'zach-d-films', 'sumur');
  assert.equal(z.steps.length, 2);
  assert.equal(z.steps[0].cwd, proj);
  assert.ok(z.steps[1].args.includes(join(proj, 'audio', 'vo.wav')));
  assert.ok(z.steps[1].args.includes('scale=1080:1920:flags=lanczos'));
});

function job(root) {
  const dir = mkdtempSync(join(tmp, 'job-'));
  writeFileSync(join(dir, 'skill.json'), JSON.stringify({ skill: 'horror-lantern', slug: 'sumur' }));
  return { id: 1, dir };
}

test('renderSkillJob: jalankan skrip, progres dari output, salin video + caption', async () => {
  const root = fbpro();
  writeFileSync(join(root, 'contents', 'sumur', 'caption.txt'), 'Caption horor');
  const out = join(root, 'contents', 'sumur', 'video', 'sumur.mp4');
  const code = `for (let i=1;i<=4;i++) console.log('frame '+i+'/4'); require('fs').writeFileSync(${JSON.stringify(out)}, 'VIDEO-HD');`;
  const fracs = [];
  const lines = [];
  const res = await renderSkillJob(job(root), {
    root,
    log: (l) => lines.push(l),
    onProgress: (f) => fracs.push(f),
    probe: async () => ({ width: 1080, height: 1920, duration: 95, hasAudio: true }),
    planFor: () => ({ out, steps: [{ cmd: process.execPath, args: ['-e', code], cwd: root }] }),
  });
  assert.equal(readFileSync(res.videoPath, 'utf8'), 'VIDEO-HD');
  assert.equal(res.duration, 95);
  assert.equal(res.caption, 'Caption horor');
  assert.ok(fracs.length >= 1 && fracs.at(-1) <= 0.99);
  assert.ok(lines.some((l) => /tanpa Claude/.test(l)));
});

test('renderSkillJob: exit code != 0 -> error berisi output terakhir; batal menghentikan proses', async () => {
  const root = fbpro();
  const out = join(root, 'contents', 'sumur', 'video', 'sumur.mp4');
  const probe = async () => ({ width: 1080, height: 1920, duration: 1, hasAudio: true });
  await assert.rejects(renderSkillJob(job(root), {
    root, probe,
    planFor: () => ({ out, steps: [{ cmd: process.execPath, args: ['-e', "console.error('shots.js rusak'); process.exit(3)"], cwd: root }] }),
  }), /exit 3.*shots\.js rusak/);

  // skrip sukses tapi tidak menulis video
  await assert.rejects(renderSkillJob(job(root), {
    root, probe,
    planFor: () => ({ out, steps: [{ cmd: process.execPath, args: ['-e', '0'], cwd: root }] }),
  }), /tidak diperbarui/);

  const ctl = new AbortController();
  const started = Date.now();
  const p = renderSkillJob(job(root), {
    root, probe, signal: ctl.signal,
    planFor: () => ({ out, steps: [{ cmd: process.execPath, args: ['-e', 'setTimeout(()=>{}, 60000)'], cwd: root }] }),
  });
  setTimeout(() => ctl.abort(), 300);
  await assert.rejects(p, /Dibatalkan/);
  assert.ok(Date.now() - started < 15_000, 'proses dihentikan');
});

test('caption: ambil bagian Facebook dari caption.txt bersekat, file polos apa adanya', async () => {
  const { captionFrom, findCaption } = await import('../src/hub/caption.js');
  const multi = '=== Caption panjang (Facebook / Reels) ===\n\nHook\n\n✨ Poin\n\n#tag\n\n=== Caption pendek (TikTok / Shorts) ===\n\nPendek\n\n=== Komentar sematan ===\n\nTanya';
  assert.equal(captionFrom(multi), 'Hook\n\n✨ Poin\n\n#tag');
  assert.equal(captionFrom('Judul\n\nIsi\n#horor\n'), 'Judul\n\nIsi\n#horor');
  const root = fbpro();
  assert.equal(findCaption(root, 'sumur'), null);
  writeFileSync(join(root, 'contents', 'sumur', 'caption.txt'), multi);
  assert.deepEqual(findCaption(root, 'sumur'), { file: 'contents/sumur/caption.txt', text: 'Hook\n\n✨ Poin\n\n#tag' });
});

test('captionPlan: skrip skill --stage caption; zach-d-films -> null (diserahkan ke Claude)', async () => {
  const { captionPlan, CAPTION_SKILLS } = await import('../src/hub/skillRender.js');
  const root = fbpro();
  assert.throws(() => captionPlan(root, 'horror-lantern', 'sumur'), /tidak ditemukan/);
  writeFileSync(join(root, 'topics', 'sumur.json'), '{}');
  for (const skill of ['horror-lantern', 'pixel-series', 'rani-reno-video', 'explain-video']) {
    assert.deepEqual(captionPlan(root, skill, 'sumur').args.slice(-3), [join('topics', 'sumur.json'), '--stage', 'caption']);
    assert.ok(CAPTION_SKILLS.has(skill));
  }
  assert.equal(captionPlan(root, 'zach-d-films', 'sumur'), null);
  assert.ok(!CAPTION_SKILLS.has('zach-d-films'));
});
