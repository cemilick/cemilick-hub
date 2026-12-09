import { openAsBlob } from 'node:fs';
import { config } from './config.js';

const GRAPH = 'https://graph.facebook.com';
const RUPLOAD = 'https://rupload.facebook.com/video-upload';
const UPLOAD_TIMEOUT_MS = 60 * 60 * 1000;
const STATUS_POLL_MS = 15_000;
const STATUS_MAX_WAIT_MS = 10 * 60 * 1000;

function requireConfig() {
  const { pageId, pageToken, graphVersion } = config.facebook;
  if (!pageId || !pageToken) throw new Error('FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN belum diisi di .env');
  return { pageId, pageToken, graphVersion };
}

async function graph(method, path, params, token) {
  const url = new URL(`${GRAPH}/${config.facebook.graphVersion}/${path}`);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  const res = await fetch(url, { method, signal: AbortSignal.timeout(60_000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`Facebook API ${path}: ${json.error?.message || `HTTP ${res.status}`}`);
  return json;
}

/**
 * Upload Reels ke Facebook Page (Reels Publishing API):
 *   1. start  -> dapat video_id
 *   2. upload biner ke rupload.facebook.com (dibaca dari disk, tidak dimuat penuh ke RAM)
 *   3. finish -> video_state=PUBLISHED + caption
 * Return video_id. Setelah finish sukses, video sudah diserahkan ke FB: jangan diulang (bisa dobel).
 */
export async function uploadReel(filePath, caption) {
  const { pageId, pageToken, graphVersion } = requireConfig();

  const { video_id: videoId } = await graph('POST', `${pageId}/video_reels`, { upload_phase: 'start' }, pageToken);
  if (!videoId) throw new Error('Facebook tidak mengembalikan video_id saat upload_phase=start');

  const blob = await openAsBlob(filePath, { type: 'video/mp4' });
  const res = await fetch(`${RUPLOAD}/${graphVersion}/${videoId}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${pageToken}`,
      offset: '0',
      file_size: String(blob.size),
    },
    body: blob,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  const up = await res.json().catch(() => ({}));
  if (!res.ok || !up.success) {
    throw new Error(`Upload Reels gagal: ${up.debug_info?.message || up.error?.message || `HTTP ${res.status}`}`);
  }

  const fin = await graph(
    'POST',
    `${pageId}/video_reels`,
    { upload_phase: 'finish', video_id: videoId, video_state: 'PUBLISHED', description: caption },
    pageToken,
  );
  if (!fin.success) throw new Error('Facebook menolak upload_phase=finish');

  return videoId;
}

/**
 * Tunggu sampai Reels selesai diproses FB. Hanya untuk informasi (tidak memicu retry).
 * Return 'published' | 'error: <pesan>' | 'processing' (bila belum selesai dalam batas waktu).
 */
export async function waitReelPublished(videoId) {
  const { pageToken } = requireConfig();
  const deadline = Date.now() + STATUS_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const { status } = await graph('GET', videoId, { fields: 'status' }, pageToken);
      if (status?.video_status === 'error' || status?.processing_phase?.status === 'error') {
        return `error: ${status?.processing_phase?.error?.message || 'gagal diproses Facebook'}`;
      }
      if (status?.publishing_phase?.status === 'complete' || status?.video_status === 'published') return 'published';
    } catch (err) {
      console.warn('[facebook] cek status gagal:', err.message);
    }
    await new Promise((r) => setTimeout(r, STATUS_POLL_MS));
  }
  return 'processing';
}
