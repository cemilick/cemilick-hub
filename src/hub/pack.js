// Membungkus proyek explain-video (contents/<slug>/3d + audio/mix.wav) menjadi zip Render Hub.
// Dipakai oleh `npm run hub:pack` (laptop) dan tombol "Render final" di Studio (server).
import AdmZip from 'adm-zip';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ALLOWED_EXT = new Set(['.html', '.js', '.mjs', '.json', '.css', '.wav', '.m4a', '.mp3', '.png', '.jpg', '.jpeg', '.webp', '.woff2', '.glb', '.txt']);
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

export class PackError extends Error {}

/**
 * @param {string} root  root proyek FBPRO
 * @param {string} slug
 * @returns {{ zip: AdmZip, manifest: {format:string, slug:string, title:string, caption:string}, warnings: string[] }}
 */
export function packProject(root, slug) {
  if (!SLUG_RE.test(String(slug || ''))) throw new PackError(`Slug tidak valid: ${slug}`);
  const base = join(root, 'contents', slug);
  const proj = join(base, '3d');
  const mix = join(base, 'audio', 'mix.wav');
  for (const need of [join(proj, 'index.html'), join(proj, 'src', 'shots.js'), mix]) {
    if (!existsSync(need)) throw new PackError(`Tidak ditemukan: ${relative(root, need).replace(/\\/g, '/')} (jalankan explain.py --stage build dulu)`);
  }
  const placeholders = (readFileSync(join(proj, 'src', 'shots.js'), 'utf8').match(/X\.placeholder\(/g) ?? []).length;
  if (placeholders) throw new PackError(`shots.js masih berisi ${placeholders} placeholder. Selesaikan semua shot dulu.`);

  const warnings = [];
  const topicFile = join(root, 'topics', `${slug}.json`);
  let topic = {};
  try {
    if (existsSync(topicFile)) topic = JSON.parse(readFileSync(topicFile, 'utf8'));
  } catch {
    warnings.push(`topics/${slug}.json tidak bisa dibaca`);
  }
  const captionFile = [join(base, 'video', 'caption-fb.txt'), join(base, 'caption.txt')].find(existsSync);
  const caption = captionFile ? readFileSync(captionFile, 'utf8').trim() : '';
  if (!caption) warnings.push('Caption tidak ditemukan (video/caption-fb.txt atau caption.txt). Bisa diisi di Render Video nanti.');

  const manifest = { format: 'explain', slug, title: String(topic.title || slug), caption };
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  zip.addLocalFile(join(proj, 'index.html'), 'project');
  const addDir = (dir, zipDir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) addDir(p, `${zipDir}/${name}`);
      else if (ALLOWED_EXT.has(extname(name).toLowerCase())) zip.addLocalFile(p, zipDir);
    }
  };
  addDir(join(proj, 'src'), 'project/src');
  addDir(join(proj, 'assets'), 'project/assets');
  zip.addLocalFile(mix, 'audio');
  return { zip, manifest, warnings };
}
