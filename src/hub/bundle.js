import AdmZip from 'adm-zip';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';

// Isi zip yang diterima (dibuat oleh `npm run hub:pack`):
//   manifest.json            { format: 'explain', slug, title, caption }
//   project/index.html       halaman render 3D
//   project/src/**.js        kode adegan
//   project/assets/**        (opsional) gambar/font tambahan
//   audio/mix.wav            audio final (voice + musik + SFX)
const ALLOWED_EXT = new Set(['.html', '.js', '.mjs', '.json', '.css', '.wav', '.m4a', '.mp3', '.png', '.jpg', '.jpeg', '.webp', '.woff2', '.glb', '.txt']);
const MAX_FILES = 800;
const MAX_UNCOMPRESSED = 800 * 1024 * 1024;
export const FORMATS = new Set(['explain']);

export class BundleError extends Error {}

/** Validasi + ekstrak zip ke destDir. Return manifest yang sudah dibersihkan. */
export function extractBundle(zipPath, destDir) {
  let zip;
  try {
    zip = new AdmZip(zipPath);
  } catch {
    throw new BundleError('File bukan zip yang valid');
  }
  const entries = zip.getEntries();
  if (entries.length > MAX_FILES) throw new BundleError(`Isi zip terlalu banyak (${entries.length} file)`);

  const root = resolve(destDir);
  let total = 0;
  const files = [];
  for (const e of entries) {
    if (e.isDirectory) continue;
    const name = e.entryName.replace(/\\/g, '/');
    const norm = posix.normalize(name);
    if (norm.startsWith('/') || norm.startsWith('../') || norm.includes('/../') || /^[a-zA-Z]:/.test(norm)) {
      throw new BundleError(`Path tidak aman di zip: ${name}`);
    }
    // Atribut symlink unix (0o120000) ditolak.
    if (((e.attr >>> 16) & 0o170000) === 0o120000) throw new BundleError(`Symlink tidak diizinkan: ${name}`);
    if (!(norm === 'manifest.json' || norm.startsWith('project/') || norm.startsWith('audio/'))) {
      throw new BundleError(`File di luar struktur yang diizinkan: ${name}`);
    }
    const ext = posix.extname(norm).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) throw new BundleError(`Jenis file tidak diizinkan: ${name}`);
    const target = resolve(root, ...norm.split('/'));
    if (!target.startsWith(root + sep)) throw new BundleError(`Path tidak aman di zip: ${name}`);
    total += e.header.size;
    if (total > MAX_UNCOMPRESSED) throw new BundleError('Isi zip terlalu besar setelah diekstrak');
    files.push({ e, target, norm });
  }

  const names = new Set(files.map((f) => f.norm));
  for (const need of ['manifest.json', 'project/index.html', 'audio/mix.wav']) {
    if (!names.has(need)) throw new BundleError(`Zip tidak berisi ${need}`);
  }
  if (![...names].some((n) => n.startsWith('project/src/'))) throw new BundleError('Zip tidak berisi project/src/');

  let manifest;
  try {
    manifest = JSON.parse(zip.readAsText(files.find((f) => f.norm === 'manifest.json').e));
  } catch {
    throw new BundleError('manifest.json tidak valid');
  }
  const format = String(manifest.format || 'explain');
  if (!FORMATS.has(format)) throw new BundleError(`Format "${format}" belum didukung Render Hub`);
  const slug = String(manifest.slug || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) throw new BundleError('manifest.slug wajib berupa huruf kecil/angka/tanda minus');

  for (const { e, target } of files) {
    const data = e.getData();
    if (data.length !== e.header.size) throw new BundleError(`Isi file rusak: ${e.entryName}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }

  return {
    format,
    slug,
    title: String(manifest.title || slug).slice(0, 200),
    caption: String(manifest.caption || '').slice(0, 5000),
  };
}

export const projectDir = (jobDir) => join(jobDir, 'project');
