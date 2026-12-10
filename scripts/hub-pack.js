// Bungkus proyek explain-video menjadi zip untuk Render Hub (dijalankan di laptop).
//   npm run hub:pack -- <slug>                  -> contents/<slug>/<slug>-hub.zip
//   npm run hub:pack -- <slug> --upload         -> sekaligus upload (butuh HUB_URL + HUB_TOKEN di env/.env)
// Isi zip: lihat src/hub/pack.js
import { readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packProject } from '../src/hub/pack.js';

const FBPRO = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const args = process.argv.slice(2);
const slug = args.find((a) => !a.startsWith('--'));
const doUpload = args.includes('--upload');
if (!slug) {
  console.error('Pemakaian: npm run hub:pack -- <slug> [--upload]');
  process.exit(1);
}

let packed;
try {
  packed = packProject(FBPRO, slug);
} catch (err) {
  console.error(`✖ ${err.message}`);
  process.exit(1);
}
for (const w of packed.warnings) console.warn(`⚠ ${w}`);
const out = join(FBPRO, 'contents', slug, `${slug}-hub.zip`);
packed.zip.writeZip(out);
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
