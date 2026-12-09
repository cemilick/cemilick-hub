// Tukar User Access Token (dari Graph API Explorer) menjadi Page Access Token tanpa kedaluwarsa,
// lalu simpan FB_PAGE_ID & FB_PAGE_ACCESS_TOKEN ke .env.
// Pemakaian: npm run fb:token -- <USER_ACCESS_TOKEN>
// Butuh FB_APP_ID dan FB_APP_SECRET di .env (App Dashboard > App settings > Basic).
import { readFileSync, writeFileSync } from 'node:fs';

const ENV_FILE = new URL('../.env', import.meta.url);
const REQUIRED = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const version = process.env.FB_GRAPH_VERSION || 'v24.0';
const G = `https://graph.facebook.com/${version}/`;

function fail(msg) {
  console.error(`\n✖ ${msg}`);
  process.exit(1);
}

async function get(path, params) {
  const url = new URL(G + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const json = await (await fetch(url)).json();
  if (json.error) fail(`${path}: ${json.error.message}`);
  return json;
}

const userToken = process.argv[2]?.trim();
const { FB_APP_ID: appId, FB_APP_SECRET: appSecret } = process.env;
if (!userToken) fail('Pemakaian: npm run fb:token -- <USER_ACCESS_TOKEN>');
if (!appId || !appSecret) fail('Isi FB_APP_ID dan FB_APP_SECRET di .env dulu (App settings > Basic).');
const appToken = `${appId}|${appSecret}`;

// 1. Cek izin token user
const { data: dbg } = await get('debug_token', { input_token: userToken, access_token: appToken });
if (!dbg.is_valid) fail('Token user tidak valid / sudah kedaluwarsa.');
if (String(dbg.app_id) !== String(appId)) fail(`Token dibuat untuk app ${dbg.app_id}, bukan FB_APP_ID ${appId}.`);
const missing = REQUIRED.filter((s) => !dbg.scopes?.includes(s));
if (missing.length) fail(`Token belum punya izin: ${missing.join(', ')}. Tambahkan di Graph API Explorer lalu buat token baru.`);

// 2. Perpanjang jadi long-lived user token
const { access_token: longUser } = await get('oauth/access_token', {
  grant_type: 'fb_exchange_token',
  client_id: appId,
  client_secret: appSecret,
  fb_exchange_token: userToken,
});

// 3. Ambil Page token (dari long-lived user token => tidak kedaluwarsa)
const { data: pages } = await get('me/accounts', { fields: 'id,name,tasks,access_token', access_token: longUser });
if (!pages?.length) fail('Tidak ada Page yang bisa diakses. Saat login di Explorer, pastikan Page dipilih (atau tambah izin business_management).');
const wanted = process.env.FB_PAGE_ID;
const page = pages.find((p) => p.id === wanted) ?? (pages.length === 1 ? pages[0] : null);
if (!page) fail(`FB_PAGE_ID ${wanted} tidak ditemukan. Page tersedia: ${pages.map((p) => `${p.name} (${p.id})`).join(', ')}`);
if (!page.tasks?.includes('CREATE_CONTENT')) fail(`Akun ini tidak punya akses CREATE_CONTENT di Page ${page.name}.`);

// 4. Verifikasi kedaluwarsa Page token
const { data: pdbg } = await get('debug_token', { input_token: page.access_token, access_token: appToken });
const expires = pdbg.expires_at ? new Date(pdbg.expires_at * 1000).toISOString() : 'Never';

// 5. Simpan ke .env
let env = readFileSync(ENV_FILE, 'utf8');
const setVar = (key, value) => {
  const line = `${key}=${value}`;
  env = new RegExp(`^${key}=.*$`, 'm').test(env) ? env.replace(new RegExp(`^${key}=.*$`, 'm'), line) : `${env.trimEnd()}\n${line}\n`;
};
setVar('FB_PAGE_ID', page.id);
setVar('FB_PAGE_ACCESS_TOKEN', page.access_token);
writeFileSync(ENV_FILE, env);

console.log(`\n✔ Page: ${page.name} (${page.id})`);
console.log(`✔ Izin: ${REQUIRED.join(', ')}`);
console.log(`✔ Token Page kedaluwarsa: ${expires}`);
console.log('✔ FB_PAGE_ID dan FB_PAGE_ACCESS_TOKEN tersimpan di .env. Restart bot agar dipakai.');
