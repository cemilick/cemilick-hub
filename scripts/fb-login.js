// Login Facebook tanpa Graph API Explorer:
// buka dialog izin di browser -> callback ke localhost -> tukar code jadi user token
// -> lanjut ke fb-token.js (long-lived + Page token tanpa kedaluwarsa, simpan ke .env).
// Pemakaian: npm run fb:login
import { createServer } from 'node:http';
import { spawnSync, exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const PORT = 8765;
const REDIRECT = `http://localhost:${PORT}/callback`;
const SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const version = process.env.FB_GRAPH_VERSION || 'v24.0';
const { FB_APP_ID: appId, FB_APP_SECRET: appSecret } = process.env;
if (!appId || !appSecret) {
  console.error('✖ Isi FB_APP_ID dan FB_APP_SECRET di .env dulu.');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const authUrl = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
authUrl.search = new URLSearchParams({
  client_id: appId,
  redirect_uri: REDIRECT,
  state,
  scope: SCOPES.join(','),
  response_type: 'code',
  auth_type: 'rerequest',
}).toString();

const page = (title, body) =>
  `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;max-width:560px;margin:60px auto"><h2>${title}</h2><p>${body}</p></body>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname !== '/callback') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

  const err = url.searchParams.get('error_description') || url.searchParams.get('error_message');
  if (err) {
    res.end(page('Gagal', err));
    console.error(`✖ Facebook: ${err}`);
    return server.close();
  }
  if (url.searchParams.get('state') !== state || !url.searchParams.get('code')) {
    res.end(page('Gagal', 'state/code tidak valid'));
    return server.close();
  }

  const tokenUrl = new URL(`https://graph.facebook.com/${version}/oauth/access_token`);
  tokenUrl.search = new URLSearchParams({
    client_id: appId,
    client_secret: appSecret,
    redirect_uri: REDIRECT,
    code: url.searchParams.get('code'),
  }).toString();
  const json = await (await fetch(tokenUrl)).json();
  if (!json.access_token) {
    res.end(page('Gagal', json.error?.message ?? 'tidak dapat token'));
    console.error(`✖ ${json.error?.message}`);
    return server.close();
  }

  res.end(page('Berhasil ✅', 'Token diterima. Tutup tab ini dan lihat terminal.'));
  server.close();
  console.log('Token user diterima, memproses token Page...');
  const script = fileURLToPath(new URL('./fb-token.js', import.meta.url));
  const r = spawnSync(process.execPath, [script, json.access_token], { stdio: 'inherit', env: process.env });
  process.exitCode = r.status ?? 1;
});

server.listen(PORT, () => {
  console.log('\nBuka link ini di browser (otomatis dibuka bila bisa), login, centang Page Cemilick.dev, setujui izin:\n');
  console.log(authUrl.toString(), '\n');
  const opener = process.platform === 'win32' ? `start "" "${authUrl}"` : process.platform === 'darwin' ? `open "${authUrl}"` : `xdg-open "${authUrl}"`;
  exec(opener, () => {});
});
