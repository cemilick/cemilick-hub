import { config } from '../config.js';

// Insight platform untuk dashboard Render Hub. Hasil di-cache supaya polling web tidak menghabiskan kuota API.
const CACHE_MS = 10 * 60 * 1000;
const GRAPH = 'https://graph.facebook.com';
let cache = null; // { at, data }

async function graph(path, params = {}) {
  const url = new URL(`${GRAPH}/${config.facebook.graphVersion}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('access_token', config.facebook.pageToken);
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const err = new Error(json.error?.message || `HTTP ${res.status}`);
    err.code = json.error?.code;
    throw err;
  }
  return json;
}

const sum = (rows, key) => rows.reduce((n, r) => n + (Number(r[key]) || 0), 0);

/** Ringkasan Page + Reels terbaru. Field yang butuh izin tambahan diabaikan dengan aman. */
async function facebookOverview() {
  const { pageId, pageToken } = config.facebook;
  if (!pageId || !pageToken) return { connected: false, reason: 'FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN belum diisi' };

  const page = await graph(pageId, { fields: 'name,fan_count,followers_count,link,category,picture.width(160).height(160){url}' });

  const reelsRes = await graph(`${pageId}/video_reels`, {
    fields: 'id,description,created_time,permalink_url,length,views,picture,likes.summary(true).limit(0),comments.summary(true).limit(0)',
    limit: '25',
  });
  const reels = (reelsRes.data ?? []).map((r) => ({
    id: r.id,
    title: String(r.description ?? '').split('\n')[0].slice(0, 120),
    createdAt: r.created_time,
    url: r.permalink_url ? `https://www.facebook.com${r.permalink_url.startsWith('/') ? '' : '/'}${r.permalink_url}` : `https://www.facebook.com/reel/${r.id}`,
    length: r.length,
    views: r.views ?? null,
    likes: r.likes?.summary?.total_count ?? 0,
    comments: r.comments?.summary?.total_count ?? 0,
    thumbnail: r.picture ?? null,
  }));

  // Insight lanjutan per video butuh izin read_insights; cek sekali di reel terbaru.
  let readInsights = false;
  if (reels[0]) {
    try {
      await graph(`${reels[0].id}/video_insights`, { metric: 'blue_reels_play_count' });
      readInsights = true;
    } catch (err) {
      readInsights = err.code !== 200 && err.code !== 10 ? null : false;
    }
  }

  return {
    connected: true,
    page: {
      id: page.id,
      name: page.name,
      category: page.category,
      link: page.link,
      picture: page.picture?.data?.url ?? null,
      followers: page.followers_count ?? page.fan_count ?? 0,
      fans: page.fan_count ?? 0,
    },
    totals: {
      reels: reels.length,
      views: reels.some((r) => r.views != null) ? sum(reels, 'views') : null,
      likes: sum(reels, 'likes'),
      comments: sum(reels, 'comments'),
    },
    reels,
    readInsights,
  };
}

export async function getInsights({ refresh = false } = {}) {
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return { ...cache.data, cached: true };
  let facebook;
  try {
    facebook = await facebookOverview();
  } catch (err) {
    facebook = { connected: Boolean(config.facebook.pageToken), error: err.message };
  }
  const data = {
    fetchedAt: new Date().toISOString(),
    platforms: {
      facebook,
      // Kerangka integrasi berikutnya. Status "available: false" = belum diimplementasikan.
      tiktok: {
        connected: false,
        available: false,
        note: 'Butuh TikTok Content Posting API (aplikasi TikTok for Developers + audit) untuk publish dan statistik.',
      },
      youtube: {
        connected: false,
        available: false,
        note: 'Bisa memakai OAuth Google yang sama (scope YouTube) untuk upload Shorts dan statistik channel.',
      },
    },
  };
  cache = { at: Date.now(), data };
  return { ...data, cached: false };
}
