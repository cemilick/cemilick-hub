import { Bot } from 'grammy';
import { config } from './config.js';
import { extractDriveFileId } from './drive.js';
import { chatCompletion } from './groq.js';
import { todayIn, formatTanggal } from './time.js';

const MAX_TG_LENGTH = 4000;

export const COMMANDS = [
  { command: 'upload', description: 'Jadwalkan video Google Drive ke Facebook Page' },
  { command: 'antrean', description: 'Lihat antrean upload' },
  { command: 'hapus', description: 'Hapus item antrean: /hapus <id>' },
  { command: 'retry', description: 'Jadwalkan ulang item gagal: /retry <id>' },
  { command: 'batal', description: 'Batalkan proses /upload yang sedang berjalan' },
  { command: 'reset', description: 'Hapus memori percakapan AI' },
  { command: 'help', description: 'Bantuan' },
];

const HELP = [
  'Perintah yang tersedia:',
  '/upload - jadwalkan video (link Google Drive lalu caption)',
  '/upload <link> - langsung dengan link',
  '/antrean - lihat antrean',
  '/hapus <id> - hapus item PENDING/FAILED',
  '/retry <id> - jadwalkan ulang item FAILED',
  '/batal - batalkan proses upload',
  '/reset - hapus memori percakapan AI',
  '/token - token login Render Hub hari ini',
  '/logoutall - keluarkan semua sesi Render Hub',
  '',
  `Aturan jadwal: maksimal 1 video per hari, tayang mulai jam ${config.schedule.publishTime} WIB. ` +
    'Kalau hari ini sudah terisi, video masuk ke hari berikutnya yang kosong.',
  '',
  'Pesan lain akan dijawab oleh AI (Groq).',
].join('\n');

function splitMessage(text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += MAX_TG_LENGTH) chunks.push(text.slice(i, i + MAX_TG_LENGTH));
  return chunks;
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function createBot(store, registerExtra) {
  const bot = new Bot(config.telegram.token);
  const tz = config.schedule.timezone;
  const allowed = new Set(config.telegram.allowedChatIds);

  // Hanya chat yang terdaftar di ALLOWED_CHAT_IDS yang boleh memakai bot.
  bot.use(async (ctx, next) => {
    if (!ctx.chat) return;
    const chatId = String(ctx.chat.id);
    if (!allowed.has(chatId)) {
      console.warn(`[bot] chat ${chatId} ditolak (tidak ada di ALLOWED_CHAT_IDS)`);
      if (ctx.message) {
        await ctx.reply(`Akses ditolak.\nChat ID kamu: ${chatId}\nTambahkan ke ALLOWED_CHAT_IDS di .env lalu restart bot.`);
      }
      return;
    }
    await next();
  });

  // Perintah tambahan (Render Hub) didaftarkan sebelum handler teks umum.
  registerExtra?.(bot);

  async function askCaption(ctx, chatId, fileId) {
    store.setState(chatId, 'WAIT_CAPTION', fileId);
    await ctx.reply('Link diterima ✅\nSekarang kirim caption untuk video ini.\n(Kirim "-" kalau tanpa caption, /batal untuk membatalkan)');
  }

  bot.command(['start', 'help'], (ctx) => ctx.reply(HELP));

  bot.command('upload', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const arg = ctx.match?.trim();
    if (arg) {
      const fileId = extractDriveFileId(arg);
      if (!fileId) return ctx.reply('Link Google Drive tidak valid. Contoh: https://drive.google.com/file/d/<ID>/view');
      return askCaption(ctx, chatId, fileId);
    }
    store.setState(chatId, 'WAIT_DRIVE_LINK');
    await ctx.reply('Kirim link Google Drive video-nya.\n(/batal untuk membatalkan)');
  });

  bot.command('batal', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const { step } = store.getState(chatId);
    store.setState(chatId, 'IDLE');
    await ctx.reply(step === 'IDLE' ? 'Tidak ada proses yang sedang berjalan.' : 'Proses upload dibatalkan.');
  });

  bot.command('antrean', async (ctx) => {
    const items = store.listActive();
    if (items.length === 0) return ctx.reply('Antrean kosong.');
    const lines = items.map((it) => {
      const icon = { PENDING: '🕒', PROCESSING: '⏳', FAILED: '❌' }[it.status] ?? '•';
      let line = `${icon} #${it.id} | ${formatTanggal(it.scheduled_date)} | ${it.status}\n   ${truncate(it.caption || '(tanpa caption)', 80)}`;
      if (it.status === 'FAILED' && it.error_message) line += `\n   Error: ${truncate(it.error_message, 150)}`;
      return line;
    });
    for (const chunk of splitMessage(`Antrean upload:\n\n${lines.join('\n\n')}`)) await ctx.reply(chunk);
  });

  bot.command('hapus', async (ctx) => {
    const id = Number.parseInt(ctx.match, 10);
    if (!Number.isInteger(id)) return ctx.reply('Format: /hapus <id>. Lihat ID di /antrean');
    const ok = store.deleteItem(id);
    await ctx.reply(ok ? `Item #${id} dihapus dari antrean.` : `Item #${id} tidak ditemukan atau sedang diproses / sudah tayang.`);
  });

  bot.command('retry', async (ctx) => {
    const id = Number.parseInt(ctx.match, 10);
    if (!Number.isInteger(id)) return ctx.reply('Format: /retry <id>. Lihat ID di /antrean');
    const date = store.retryItem(id, todayIn(tz));
    await ctx.reply(date ? `Item #${id} dijadwalkan ulang ke ${formatTanggal(date)}.` : `Item #${id} tidak ditemukan atau statusnya bukan FAILED.`);
  });

  bot.command('reset', async (ctx) => {
    store.clearHistory(String(ctx.chat.id));
    await ctx.reply('Memori percakapan AI sudah dihapus.');
  });

  bot.on('message:text', async (ctx) => {
    const chatId = String(ctx.chat.id);
    const text = ctx.message.text.trim();

    if (text.startsWith('/')) return ctx.reply('Perintah tidak dikenal. Ketik /help');

    const state = store.getState(chatId);

    if (state.step === 'WAIT_DRIVE_LINK') {
      const fileId = extractDriveFileId(text);
      if (!fileId) {
        return ctx.reply('Itu bukan link Google Drive yang valid. Contoh: https://drive.google.com/file/d/<ID>/view\nCoba lagi atau /batal');
      }
      return askCaption(ctx, chatId, fileId);
    }

    if (state.step === 'WAIT_CAPTION') {
      const caption = text === '-' ? '' : ctx.message.text;
      const { id, scheduledDate } = store.enqueue({ chatId, driveFileId: state.driveFileId, caption }, todayIn(tz));
      return ctx.reply(
        `📅 Masuk antrean #${id}\nJadwal tayang: ${formatTanggal(scheduledDate)}, mulai jam ${config.schedule.publishTime} WIB.\n` +
          'Notifikasi akan dikirim setelah video diunggah. Cek /antrean kapan saja.',
      );
    }

    await replyWithAi(ctx, chatId, ctx.message.text);
  });

  bot.on('message', async (ctx) => {
    const { step } = store.getState(String(ctx.chat.id));
    await ctx.reply(step === 'IDLE' ? 'Saat ini aku hanya bisa membaca pesan teks.' : 'Kirim dalam bentuk teks ya. (/batal untuk membatalkan)');
  });

  async function replyWithAi(ctx, chatId, text) {
    await ctx.replyWithChatAction('typing').catch(() => {});
    try {
      const messages = [
        { role: 'system', content: config.groq.systemPrompt },
        ...store.getHistory(chatId, config.groq.historyLimit),
        { role: 'user', content: text },
      ];
      const answer = await chatCompletion(messages);
      store.addHistory(chatId, 'user', text);
      store.addHistory(chatId, 'assistant', answer);
      for (const chunk of splitMessage(answer)) await ctx.reply(chunk);
    } catch (err) {
      console.error('[groq]', err.message);
      await ctx.reply(`Maaf, AI sedang bermasalah: ${err.message}`);
    }
  }

  bot.catch(({ error, ctx }) => {
    console.error(`[bot] error saat memproses update ${ctx?.update?.update_id}:`, error);
  });

  return bot;
}
