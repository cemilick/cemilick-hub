// Upload satu video lokal sebagai Reels ke Page (untuk tes, tanpa Drive/Telegram).
// Pemakaian: npm run fb:upload -- <file.mp4> <caption.txt>
import { readFileSync, existsSync } from 'node:fs';

process.env.TELEGRAM_BOT_TOKEN ||= 'unused';
const { uploadReel, waitReelPublished } = await import('../src/facebook.js');

const [file, captionFile] = process.argv.slice(2);
if (!file || !existsSync(file)) {
  console.error('Pemakaian: npm run fb:upload -- <file.mp4> [caption.txt]');
  process.exit(1);
}
const caption = captionFile ? readFileSync(captionFile, 'utf8').trim() : '';

console.log(`Mengunggah ${file} ...`);
const videoId = await uploadReel(file, caption);
console.log(`Terkirim. video_id=${videoId}. Menunggu Facebook memproses...`);
console.log(`Status: ${await waitReelPublished(videoId)}`);
