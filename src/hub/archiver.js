import { existsSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import { todayIn } from '../time.js';
import { driveConfigured, findOrCreateFolder, createFolder, uploadVerified, folderUrl } from './gdrive.js';

const ROOT_KEY = 'drive_archive_root';

/**
 * Arsip video yang sudah tayang ke Google Drive, lalu hapus dari server.
 * - Otomatis ARCHIVE_AFTER_DAYS hari setelah tayang, atau langsung lewat tombol "Arsipkan sekarang".
 * - File lokal HANYA dihapus bila semua file di Drive cocok MD5 + ukurannya.
 */
export function createArchiver(hubStore, { notify = () => {} } = {}) {
  let busy = Promise.resolve();

  async function rootFolder() {
    const cached = hubStore.getKv(ROOT_KEY);
    if (cached) return cached;
    const id = await findOrCreateFolder(config.google.archiveFolderName);
    hubStore.setKv(ROOT_KEY, id);
    return id;
  }

  async function doArchive(id) {
    const job = hubStore.claimArchive(id);
    if (!job) throw new Error('Video belum tayang, sudah diarsip, atau sedang diarsip.');
    try {
      if (!driveConfigured()) throw new Error('Google Drive belum dihubungkan (npm run google:login)');
      let root = await rootFolder();
      let folderId;
      const folderName = `${todayIn(config.schedule.timezone)} ${job.slug} #${job.id}`;
      try {
        folderId = await createFolder(folderName, root);
      } catch (err) {
        // Folder induk mungkin dihapus manual dari Drive: buat ulang sekali.
        hubStore.setKv(ROOT_KEY, '');
        root = await rootFolder();
        folderId = await createFolder(folderName, root);
      }

      const captionPath = join(job.dir, 'caption.txt');
      writeFileSync(captionPath, job.caption ?? '', 'utf8');
      const files = [
        [join(job.dir, 'output.mp4'), `${job.slug}.mp4`, 'video/mp4'],
        [join(job.dir, 'bundle.zip'), `${job.slug}-project.zip`, 'application/zip'],
        [captionPath, 'caption.txt', 'text/plain'],
        [join(job.dir, 'render.log'), 'render.log', 'text/plain'],
      ].filter(([p]) => existsSync(p));
      if (!files.some(([p]) => p.endsWith('output.mp4'))) throw new Error('output.mp4 tidak ditemukan di server');

      for (const [path, name, mime] of files) await uploadVerified(path, name, folderId, mime);

      const url = folderUrl(folderId);
      await rm(job.dir, { recursive: true, force: true });
      hubStore.setArchive(job.id, 'ARCHIVED', { url });
      console.log(`[archive] job #${job.id} diarsip ke ${url}, file lokal dihapus`);
      notify(job, 'archived', url);
      return url;
    } catch (err) {
      hubStore.setArchive(job.id, 'ARCHIVE_FAILED', { error: err.message.slice(0, 1000) });
      console.error(`[archive] job #${job.id} gagal:`, err.message);
      notify(job, 'archive_failed', err.message);
      throw err;
    }
  }

  /** Antrekan arsip (satu per satu, upload Drive tidak paralel). */
  function archive(id) {
    const run = busy.then(() => doArchive(id));
    busy = run.catch(() => {});
    return run;
  }

  let warned = false;
  async function sweep() {
    const ids = hubStore.dueArchive(config.hub.archiveAfterDays);
    if (!ids.length) return;
    if (!driveConfigured()) {
      if (!warned) console.warn(`[archive] ${ids.length} video menunggu arsip, tetapi Google Drive belum dihubungkan. File lokal TIDAK dihapus.`);
      warned = true;
      return;
    }
    for (const id of ids) await archive(id).catch(() => {});
  }

  hubStore.recoverArchiving();
  const timer = setInterval(() => sweep().catch((e) => console.error('[archive]', e.message)), 30 * 60 * 1000);
  setTimeout(() => sweep().catch((e) => console.error('[archive]', e.message)), 60_000);

  return { archive, sweep, stop: () => clearInterval(timer) };
}
