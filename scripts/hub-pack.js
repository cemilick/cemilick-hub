// Bungkus proyek explain-video menjadi zip untuk Render Hub (dijalankan di laptop).
//   npm run hub:pack -- <slug>                  -> contents/<slug>/<slug>-hub.zip
//   npm run hub:pack -- <slug> --upload         -> sekaligus upload (butuh HUB_URL + HUB_TOKEN di env/.env)
// Isi zip: manifest.json, project/index.html, project/src/**, project/assets/** (bila ada), audio/mix.wav
import AdmZip from 'adm-zip';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FBPRO = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ALLOWED_EXT = new Set(['.html', '.js', '.mjs', '.json', '.css', '.wav', '.m4a', '.mp3', '.png', '.jpg', '.jpeg', '.webp', '.woff2', '.glb', '.txt']);

const args = process.argv.slice(2);
const slug = args.find((a) => !a.startsWith('--'));
const doUpload = args.includes('--upload');
if (!slug) {
  console.error('Pemakaian: npm run hub:pack -- <slug> [--upload]');
  process.exit(1);
}

const base = join(FBPRO, 'contents', slug);
const proj = join(base, '3d');
const mix = join(base, 'audio', 'mix.wav');
for (const need of [join(proj, 'index.html'), join(proj, 'src', 'shots.js'), mix]) {
  if (!existsSync(need)) {
    console.error(`✖ Tidak ditemukan: ${relative(FBPRO, need)} (jalankan explain.py --stage build dulu)`);
    process.exit(1);
  }
}
const placeholders = (readFileSync(join(proj, 'src', 'shots.js'), 'utf8').match(/X\.placeholder\(/g) ?? []).length;
if (placeholders) {
  console.error(`✖ shots.js masih berisi ${placeholders} placeholder. Selesaikan semua shot dulu.`);
  process.exit(1);
}

// Metadata
const topicFile = join(FBPRO, 'topics', `${slug}.json`);
const topic = existsSync(topicFile) ? JSON.parse(readFileSync(topicFile, 'utf8')) : {};
const captionFile = [join(base, 'video', 'caption-fb.txt'), join(base, 'caption.txt')].find(existsSync);
const caption = captionFile ? readFileSync(captionFile, 'utf8').trim() : '';
if (!caption) console.warn('⚠ Caption tidak ditemukan (video/caption-fb.txt atau caption.txt). Bisa diisi di web nanti.');

const zip = new AdmZip();
zip.addFile('manifest.json', Buffer.from(JSON.stringify({ format: 'explain', slug, title: topic.title || slug, caption }, null, 2)));
zip.addLocalFile(join(proj, 'index.html'), 'project');

function addDir(dir, zipDir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) addDir(p, `${zipDir}/${name}`);
    else if (ALLOWED_EXT.has(extname(name).toLowerCase())) zip.addLocalFile(p, zipDir);
  }
}
addDir(join(proj, 'src'), 'project/src');
addDir(join(proj, 'assets'), 'project/assets');
zip.addLocalFile(mix, 'audio');

const out = join(base, `${slug}-hub.zip`);
zip.writeZip(out);
console.log(`✔ ${relative(FBPRO, out)} (${(statSync(out).size / 1e6).toFixed(1)} MB)`);

if (doUpload) {
  const hubUrl = process.env.HUB_URL?.replace(/\/+$/, '');
  const token = process.env.HUB_TOKEN;
  if (!hubUrl || !token) {
    console.error('✖ Isi HUB_URL dan HUB_TOKEN (token hari ini dari /token) untuk --upload');
    process.exit(1);
  }
  const origin = new URL(hubUrl).origin;
  const login = await fetch(`${hubUrl}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
    body: new URLSearchParams({ token }),
  });
  const sid = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('hub_sid=') && c.length > 9);
  if (!sid) {
    console.error(`✖ Login gagal (${login.headers.get('location') ?? login.status}). Token salah/kedaluwarsa?`);
    process.exit(1);
  }
  console.log('Mengunggah ke Render Hub...');
  const res = await fetch(`${hubUrl}/api/upload`, {
    method: 'POST',
    headers: { Cookie: sid, 'X-Hub': '1', 'Content-Type': 'application/zip', Origin: origin },
    body: readFileSync(out),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status !== 201) {
    console.error(`✖ Upload gagal: ${json.error ?? res.status}`);
    process.exit(1);
  }
  console.log(`✔ Masuk antrean render sebagai job #${json.job.id}. Pantau di ${hubUrl}`);
  await fetch(`${hubUrl}/logout`, { method: 'POST', redirect: 'manual', headers: { Cookie: sid, Origin: origin } }).catch(() => {});
}
