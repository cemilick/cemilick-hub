import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GoogleAuth } from 'google-auth-library';
import { config } from './config.js';

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;
const ID = '([a-zA-Z0-9_-]{10,})';

/** Ambil file ID dari berbagai bentuk link Google Drive. Return null bila bukan link Drive. */
export function extractDriveFileId(text) {
  const input = text.trim();
  if (!/(drive|docs)\.google\.com|drive\.usercontent\.google\.com/.test(input)) return null;
  const patterns = [new RegExp(`/file/d/${ID}`), new RegExp(`[?&]id=${ID}`), new RegExp(`/d/${ID}`)];
  for (const re of patterns) {
    const match = input.match(re);
    if (match) return match[1];
  }
  return null;
}

let auth;
async function getAccessToken() {
  if (!config.google.serviceAccountFile) return null;
  auth ??= new GoogleAuth({
    keyFile: config.google.serviceAccountFile,
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  return token;
}

/**
 * Unduh file Drive langsung ke disk (stream, tidak ditampung di RAM).
 * Dengan service account -> Drive API v3; tanpa itu -> unduhan publik ("Anyone with the link").
 */
export async function downloadDriveFile(fileId) {
  const token = await getAccessToken();
  const url = token
    ? `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`
    : `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new Error(`Download Drive gagal (HTTP ${res.status}) ${body}`);
  }
  if ((res.headers.get('content-type') || '').includes('text/html')) {
    await res.body?.cancel();
    throw new Error(
      'Drive membalas halaman HTML, bukan file. Pastikan file dibagikan "Anyone with the link" ' +
        'atau isi GOOGLE_SERVICE_ACCOUNT_FILE dan share file ke email service account.',
    );
  }

  const filePath = join(config.paths.tmp, `${fileId}-${Date.now()}.mp4`);
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(filePath));
  } catch (err) {
    await rm(filePath, { force: true });
    throw err;
  }
  return filePath;
}
