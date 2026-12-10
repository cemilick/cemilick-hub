import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PackError, packProject } from '../src/hub/pack.js';
import { extractBundle } from '../src/hub/bundle.js';

function fbpro({ placeholder = false, caption = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pack-'));
  const base = join(root, 'contents', 'langit');
  mkdirSync(join(base, '3d', 'src'), { recursive: true });
  mkdirSync(join(base, '3d', 'assets'), { recursive: true });
  mkdirSync(join(base, 'audio'), { recursive: true });
  mkdirSync(join(base, 'video'), { recursive: true });
  mkdirSync(join(root, 'topics'), { recursive: true });
  writeFileSync(join(base, '3d', 'index.html'), '<html></html>');
  writeFileSync(join(base, '3d', 'src', 'shots.js'), placeholder ? 'X.placeholder("a")' : 'export default [];');
  writeFileSync(join(base, '3d', 'src', 'secret.env'), 'X=1'); // ekstensi tak diizinkan -> dilewati
  writeFileSync(join(base, '3d', 'assets', 'logo.png'), 'png');
  writeFileSync(join(base, 'audio', 'mix.wav'), 'RIFF');
  writeFileSync(join(root, 'topics', 'langit.json'), JSON.stringify({ title: 'Kenapa Langit Biru?' }));
  if (caption) writeFileSync(join(base, 'video', 'caption-fb.txt'), 'Caption FB\n');
  return root;
}

test('packProject: zip valid untuk Render Hub', () => {
  const root = fbpro();
  const { zip, manifest, warnings } = packProject(root, 'langit');
  assert.deepEqual(manifest, { format: 'explain', slug: 'langit', title: 'Kenapa Langit Biru?', caption: 'Caption FB' });
  assert.deepEqual(warnings, []);
  const names = zip.getEntries().map((e) => e.entryName).sort();
  assert.ok(names.includes('project/src/shots.js') && names.includes('project/assets/logo.png') && names.includes('audio/mix.wav'));
  assert.ok(!names.some((n) => n.endsWith('.env')));
  const file = join(root, 'out.zip');
  zip.writeZip(file);
  assert.equal(extractBundle(file, join(root, 'job')).title, 'Kenapa Langit Biru?');
});

test('packProject: error jelas untuk slug/berkas/placeholder; peringatan caption', () => {
  assert.throws(() => packProject(fbpro(), '../etc'), PackError);
  assert.throws(() => packProject(fbpro(), 'tidak-ada'), /Tidak ditemukan: contents\/tidak-ada\/3d\/index\.html/);
  assert.throws(() => packProject(fbpro({ placeholder: true }), 'langit'), /placeholder/);
  assert.match(packProject(fbpro({ caption: false }), 'langit').warnings[0], /Caption/);
});
