import { setDefaultResultOrder } from 'node:dns';
import { mkdirSync } from 'node:fs';
import { config } from './config.js';
import { createStore } from './store.js';
import { createBot, COMMANDS } from './bot.js';
import { startScheduler } from './scheduler.js';
import { createHub, HUB_COMMANDS } from './hub/index.js';

// Banyak ISP rumahan punya jalur IPv6 yang tidak stabil; utamakan IPv4.
setDefaultResultOrder('ipv4first');

/** Rangkai pesan error beserta penyebabnya (grammY HttpError -> fetch error -> kode jaringan). */
function describeError(err) {
  const parts = [];
  for (let e = err, depth = 0; e && depth < 5; e = e.error ?? e.cause, depth++) {
    parts.push(e.code ? `${e.message} (${e.code})` : e.message);
  }
  return parts.join(' <- ');
}

async function withRetry(label, fn, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) {
        console.warn(`[bot] ${label} gagal setelah ${i} percobaan: ${describeError(err)}`);
        return undefined;
      }
      const delay = 2000 * i;
      console.warn(`[bot] ${label} gagal (percobaan ${i}/${attempts}), coba lagi ${delay / 1000} dtk: ${describeError(err)}`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

const store = createStore(config.paths.db);
mkdirSync(config.paths.tmp, { recursive: true });

const hub = config.hub.enabled ? createHub(store) : null;
const bot = createBot(store, hub?.registerBot);

if (config.telegram.allowedChatIds.length === 0) {
  console.warn('[bot] ALLOWED_CHAT_IDS kosong: semua chat akan ditolak. Kirim pesan ke bot untuk melihat Chat ID kamu.');
}

// Item yang terhenti saat PROCESSING (mis. server mati di tengah upload) ditandai FAILED,
// bukan diulang otomatis, supaya tidak ada risiko video tayang dua kali.
for (const item of store.recoverInterrupted()) {
  await withRetry('notif recover', () =>
    bot.api.sendMessage(item.chat_id, `⚠️ Upload video #${item.id} terhenti karena bot restart. Cek Facebook dulu; kalau belum tayang, kirim /retry ${item.id}`),
  );
}

await withRetry('setMyCommands', () => bot.api.setMyCommands([...COMMANDS, ...(hub ? HUB_COMMANDS : [])]));

const scheduler = startScheduler(bot, store, hub?.schedulerHooks);
hub?.start(bot, scheduler);

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[bot] ${signal} diterima, mematikan bot...`);
  scheduler.stop();
  hub?.stop();
  await bot.stop();
  store.close();
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

// Long polling. grammY otomatis menghapus webhook lama untuk token ini saat start.
await bot.start({
  onStart: (me) => console.log(`[bot] @${me.username} berjalan (long polling)`),
});
