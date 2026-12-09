import { rm } from 'node:fs/promises';
import { config } from './config.js';
import { downloadDriveFile } from './drive.js';
import { uploadReel, waitReelPublished } from './facebook.js';
import { timeIn, todayIn, formatTanggal } from './time.js';

/**
 * Penerbit Reels + penjadwal harian.
 * - Tiap CHECK_INTERVAL_MINUTES, mulai PUBLISH_TIME: ambil 1 item PENDING yang jadwalnya <= hari ini
 *   (maksimal 1 tayang per hari) lalu upload.
 * - publishNow(): dipakai Render Hub untuk tombol "Publish sekarang".
 * Sumber video: file lokal hasil Render Hub (local_path) atau Google Drive (drive_file_id).
 *
 * hooks.onPosted(item, videoId)   dipanggil sesaat setelah FB menerima video
 * hooks.postedMarkup(item)        reply_markup opsional untuk notifikasi "sudah tayang"
 */
export function startScheduler(bot, store, hooks = {}) {
  const { timezone, publishTime, checkIntervalMinutes, maxAttempts } = config.schedule;
  let running = false;

  const notify = (chatId, text, extra) =>
    bot.api.sendMessage(chatId, text, extra).catch((err) => console.error('[scheduler] gagal kirim notif:', err.message));

  async function publishItem(item, { retryable }) {
    const today = todayIn(timezone);
    console.log(`[scheduler] memproses #${item.id} (percobaan ${item.attempts})`);
    let tmpPath;
    let videoId;
    try {
      let filePath = item.local_path;
      if (!filePath) filePath = tmpPath = await downloadDriveFile(item.drive_file_id);
      videoId = await uploadReel(filePath, item.caption);
      // Sudah diserahkan ke Facebook: tandai POSTED sekarang supaya error berikutnya tidak memicu upload dobel.
      store.markPosted(item.id, videoId, today);
      console.log(`[scheduler] #${item.id} terkirim sebagai Reels, video id ${videoId}`);
      try {
        hooks.onPosted?.(item, videoId);
      } catch (err) {
        console.error('[scheduler] onPosted error:', err.message);
      }
      if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {});
      tmpPath = undefined;

      const status = await waitReelPublished(videoId);
      const statusText = {
        published: '✅ Reels sudah tayang di Facebook Page.',
        processing: '⏳ Reels sudah terkirim, Facebook masih memprosesnya. Cek Page beberapa menit lagi.',
      }[status] ?? `⚠️ Reels terkirim tetapi Facebook melaporkan masalah (${status}). Cek Page / Meta Business Suite.`;
      const markup = hooks.postedMarkup?.(item);
      await notify(
        item.chat_id,
        `${statusText}\n#${item.id} | Jadwal: ${formatTanggal(item.scheduled_date)}\nVideo ID: ${videoId}`,
        markup ? { reply_markup: markup } : undefined,
      );
      return { ok: true, videoId };
    } catch (err) {
      if (videoId) {
        console.error(`[scheduler] #${item.id} error setelah terkirim:`, err.message);
        return { ok: true, videoId };
      }
      console.error(`[scheduler] #${item.id} gagal:`, err.message);
      // Publish manual tidak diulang otomatis (maxAttempts 0 = langsung FAILED).
      const status = store.markFailed(item.id, err.message, retryable ? maxAttempts : 0);
      if (status === 'FAILED') {
        await notify(
          item.chat_id,
          `❌ Video #${item.id} gagal diunggah${retryable ? ` setelah ${item.attempts} percobaan` : ''}.\n` +
            `Error: ${err.message}\n\nPerbaiki masalahnya lalu kirim /retry ${item.id}`,
        );
      } else {
        await notify(
          item.chat_id,
          `⚠️ Upload video #${item.id} gagal (percobaan ${item.attempts}/${maxAttempts}), ` +
            `akan dicoba lagi dalam ${checkIntervalMinutes} menit.\nError: ${err.message}`,
        );
      }
      return { ok: false, error: err.message };
    } finally {
      if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {});
    }
  }

  async function processDue() {
    if (timeIn(timezone) < publishTime) return;
    const item = store.claimDue(todayIn(timezone));
    if (item) await publishItem(item, { retryable: true });
  }

  /** Jalankan fn secara eksklusif (tidak pernah dua upload bersamaan). */
  async function exclusive(fn) {
    while (running) await new Promise((r) => setTimeout(r, 1000));
    running = true;
    try {
      return await fn();
    } finally {
      running = false;
    }
  }

  async function tick() {
    if (running) return; // upload sebelumnya belum selesai
    try {
      await exclusive(processDue);
    } catch (err) {
      console.error('[scheduler] error:', err);
    }
  }

  /**
   * Publish langsung tanpa menunggu jadwal. Melempar error bila video ini sudah ada di antrean / sudah tayang.
   * Return { item, done } — done = Promise hasil upload (berjalan di latar).
   */
  function publishNow({ chatId, caption, localPath, renderJobId }) {
    const item = store.tx(() => {
      const existing = store.activeForJob(renderJobId);
      if (existing) throw new Error(`Video ini sudah ada di antrean #${existing.id} (${existing.status}).`);
      return store.insertProcessing({ chatId, caption, localPath, renderJobId }, todayIn(timezone));
    });
    const done = exclusive(() => publishItem(item, { retryable: false }));
    return { item, done };
  }

  const timer = setInterval(tick, checkIntervalMinutes * 60_000);
  tick();
  console.log(`[scheduler] aktif: cek tiap ${checkIntervalMinutes} menit, jam tayang ${publishTime} ${timezone}`);

  return { stop: () => clearInterval(timer), publishNow };
}
