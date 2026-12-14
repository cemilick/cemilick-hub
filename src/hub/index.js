import { InlineKeyboard } from 'grammy';
import { config } from '../config.js';
import { createHubStore } from './hubStore.js';
import { createAuth } from './auth.js';
import { createArchiver } from './archiver.js';
import { startRenderWorker } from './renderer.js';
import { startHubServer } from './server.js';
import { driveConfigured } from './gdrive.js';
import { createStudio } from './studio.js';
import { opencodeAvailable } from './opencode.js';

export const HUB_COMMANDS = [
  { command: 'token', description: 'Token login Render Hub hari ini' },
  { command: 'logoutall', description: 'Keluarkan semua sesi Render Hub' },
];

/**
 * Render Hub: web upload zip -> antrean render 1080p -> publish/antrekan -> arsip Drive.
 * Pemakaian di index.js:
 *   const hub = createHub(store);                 // sebelum createBot
 *   const bot = createBot(store, hub.registerBot);
 *   const scheduler = startScheduler(bot, store, hub.schedulerHooks);
 *   hub.start(bot, scheduler);
 */
export function createHub(store) {
  const hubStore = createHubStore(store.db);
  const notifyChatId = config.telegram.allowedChatIds[0];
  let bot = null;

  const tg = (text, extra) => {
    if (!bot || !notifyChatId) return;
    bot.api.sendMessage(notifyChatId, text, extra).catch((err) => console.error('[hub] gagal kirim Telegram:', err.message));
  };

  const tokenMessage = ({ token, day }) =>
    `🔑 Token Render Hub untuk ${day}:\n\n<code>${token}</code>\n\n` +
    'Berlaku sampai 23:59 WIB hari ini. Sesi yang sudah login tetap aktif sampai 7 hari.';

  const auth = createAuth(hubStore, {
    timezone: config.schedule.timezone,
    sessionDays: config.hub.sessionDays,
    onRotate: (t) => tg(tokenMessage(t), { parse_mode: 'HTML' }),
  });

  const archiveKeyboard = (jobId) => new InlineKeyboard().text('📦 Arsipkan ke Drive sekarang', `archive:${jobId}`);

  const archiver = createArchiver(hubStore, {
    notify: (job, kind, detail) => {
      if (kind === 'archived') tg(`📦 "${job.title}" sudah diarsip ke Google Drive dan dihapus dari server.\n${detail}`);
      else tg(`⚠️ Arsip "${job.title}" gagal: ${detail}\nFile di server TIDAK dihapus. Akan dicoba lagi otomatis.`, { reply_markup: archiveKeyboard(job.id) });
    },
  });

  const worker = startRenderWorker(hubStore, {
    skillRoot: config.studio.dir,
    notify: (job, kind, detail) => {
      if (kind === 'rendered') tg(`🎬 Render selesai: "${job.title}" (#${job.id}).\nBuka Render Hub untuk preview, lalu Publish / Antrekan.`);
      else tg(`❌ Render "${job.title}" (#${job.id}) gagal:\n${String(detail).slice(0, 500)}`);
      // catat juga di chat proyek Studio asalnya (bila ada)
      const sid = studio?.findByJob(job.id);
      if (sid) {
        try {
          studio.note(sid, kind === 'rendered'
            ? `✅ Render final job #${job.id} selesai. Video siap dipublish di Render Final Video. Chat dibuka lagi.`
            : `❌ Render final job #${job.id} gagal: ${String(detail).slice(0, 300)}. Chat dibuka lagi; perbaiki lalu klik Render final lagi.`, kind !== 'rendered');
        } catch { /* proyek sudah dihapus */ }
      }
    },
  });

  // Studio AI Agent: proyek video lewat skill Claude Code di folder FBPRO server.
  const ocVersion = config.studio.opencode.enabled ? opencodeAvailable(config.studio.opencode.bin) : null;
  if (config.studio.opencode.enabled) {
    console.log(ocVersion ? `[studio] mesin opencode: ${ocVersion}${config.studio.opencode.model ? ` · model ${config.studio.opencode.model}` : ''}`
      : `[studio] PERINGATAN: perintah '${config.studio.opencode.bin}' tidak bisa dijalankan; Studio hanya memakai akun Claude`);
  }
  const studio = createStudio({
    root: config.studio.dir,
    dataDir: `${config.hub.dir}/studio`,
    instance: config.studio.instance,
    model: config.studio.model,
    opencode: { ...config.studio.opencode, enabled: config.studio.opencode.enabled && Boolean(ocVersion) },
    maxRunning: config.studio.maxRunning,
    timeoutMs: config.studio.timeoutMin * 60_000,
    onFinish: (s, info) => {
      // proses singkat tidak perlu notifikasi; user biasanya masih menatap layar
      if (info.durationMs < 60_000 && info.ok) return;
      if (info.stopped) return;
      const files = info.newFiles.length ? `\nFile: ${info.newFiles.slice(0, 4).join(', ')}` : '';
      tg(info.ok
        ? `🤖 Studio "${s.title}": Claude selesai membalas.${files}\nBuka Render Hub → AI Agent.`
        : `⚠️ Studio "${s.title}" berhenti: ${String(info.error).slice(0, 300)}`);
    },
  });

  const schedulerHooks = {
    onPosted(item, videoId) {
      if (item.render_job_id) hubStore.setPosted(item.render_job_id, videoId);
    },
    postedMarkup(item) {
      if (!item.render_job_id) return undefined;
      return driveConfigured() ? archiveKeyboard(item.render_job_id) : undefined;
    },
  };

  /** Dipanggil createBot setelah middleware allowlist, sebelum handler teks umum. */
  function registerBot(b) {
    b.command('token', async (ctx) => {
      const t = auth.currentToken();
      await ctx.reply(tokenMessage(t), { parse_mode: 'HTML' });
    });
    b.command('logoutall', async (ctx) => {
      const n = auth.logoutAll();
      await ctx.reply(`🔒 ${n} sesi Render Hub dikeluarkan. Login lagi dengan /token.`);
    });
    b.callbackQuery(/^archive:(\d+)$/, async (ctx) => {
      const id = Number(ctx.match[1]);
      await ctx.answerCallbackQuery({ text: 'Mengarsip ke Google Drive…' });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      archiver.archive(id).catch(async (err) => {
        // Notifikasi gagal sudah dikirim archiver bila proses sempat jalan; ini untuk penolakan awal.
        if (/belum tayang|sudah diarsip|sedang diarsip/.test(err.message)) await ctx.reply(`ℹ️ ${err.message}`).catch(() => {});
      });
    });
  }

  let rotationTimer;
  let server;
  function start(botInstance, scheduler) {
    bot = botInstance;
    if (!notifyChatId) console.warn('[hub] ALLOWED_CHAT_IDS kosong: token & notifikasi Render Hub tidak bisa dikirim.');
    auth.checkRotation();
    rotationTimer = setInterval(() => auth.checkRotation(), 30_000);
    server = startHubServer({ hubStore, store, auth, worker, archiver, studio, publisher: scheduler, notifyChatId, tg });
  }

  function stop() {
    clearInterval(rotationTimer);
    worker.stop();
    archiver.stop();
    studio.stopAll();
    server?.close();
  }

  return { hubStore, auth, registerBot, schedulerHooks, start, stop };
}
