// Hubungkan Google Drive akun sendiri untuk arsip video (sekali saja).
//   npm run google:login
// Butuh GOOGLE_OAUTH_CLIENT_ID + GOOGLE_OAUTH_CLIENT_SECRET (OAuth client tipe "Desktop app").
// Hasil: GOOGLE_OAUTH_REFRESH_TOKEN ditulis ke .env. Salin baris itu ke .env server bila login dilakukan di laptop.
import { createServer } from 'node:http';
import { exec } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PORT = 8766;
const REDIRECT = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));
const { GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret } = process.env;
if (!clientId || !clientSecret) {
  console.error('✖ Isi GOOGLE_OAUTH_CLIENT_ID dan GOOGLE_OAUTH_CLIENT_SECRET di .env dulu (lihat README).');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: SCOPE,
  access_type: 'offline',
  prompt: 'consent', // paksa refresh token baru
  state,
  code_challenge: challenge,
  code_challenge_method: 'S256',
}).toString();

function saveEnv(key, value) {
  const text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  writeFileSync(ENV_FILE, re.test(text) ? text.replace(re, line) : `${text.trimEnd()}\n${line}\n`);
}

const page = (title, body) =>
  `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;max-width:560px;margin:60px auto"><h2>${title}</h2><p>${body}</p></body>`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT);
  if (url.pathname !== '/callback') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const fail = (msg) => {
    res.end(page('Gagal', msg));
    console.error(`✖ ${msg}`);
    server.close();
    process.exitCode = 1;
  };
  if (url.searchParams.get('error')) return fail(url.searchParams.get('error'));
  if (url.searchParams.get('state') !== state || !url.searchParams.get('code')) return fail('state/code tidak valid');

  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: url.searchParams.get('code'),
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: REDIRECT,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
  });
  const json = await r.json();
  if (!json.refresh_token) return fail(json.error_description || json.error || 'Google tidak memberi refresh token');

  saveEnv('GOOGLE_OAUTH_REFRESH_TOKEN', json.refresh_token);
  res.end(page('Berhasil ✅', 'Google Drive terhubung. Tutup tab ini dan lihat terminal.'));
  server.close();
  console.log('✔ GOOGLE_OAUTH_REFRESH_TOKEN disimpan ke .env');
  console.log('  Login dilakukan di laptop? Salin baris GOOGLE_OAUTH_REFRESH_TOKEN ke .env server lalu restart bot.');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('\nBuka link ini di browser (otomatis dibuka bila bisa), pilih akun Google, lalu izinkan:\n');
  console.log(authUrl.toString(), '\n');
  const opener = process.platform === 'win32' ? `start "" "${authUrl}"` : process.platform === 'darwin' ? `open "${authUrl}"` : `xdg-open "${authUrl}"`;
  exec(opener, () => {});
});
