import { OAuth2Client } from 'google-auth-library';
import { createReadStream, openAsBlob, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { config } from '../config.js';

// Upload ke Google Drive akun sendiri (OAuth refresh token dari `npm run google:login`).
// Scope drive.file: aplikasi hanya bisa melihat/mengubah file yang ia buat sendiri.
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

export const driveConfigured = () =>
  Boolean(config.google.clientId && config.google.clientSecret && config.google.refreshToken);

let client;
async function authHeader() {
  if (!driveConfigured()) throw new Error('Google Drive belum dihubungkan (jalankan npm run google:login)');
  client ??= new OAuth2Client(config.google.clientId, config.google.clientSecret);
  client.setCredentials({ refresh_token: config.google.refreshToken });
  const { token } = await client.getAccessToken();
  if (!token) throw new Error('Gagal mendapat access token Google');
  return { Authorization: `Bearer ${token}` };
}

async function api(method, url, { json, headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: { ...(await authHeader()), ...(json ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
    signal: AbortSignal.timeout(60 * 60 * 1000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = text;
    try {
      msg = JSON.parse(text).error?.message ?? text;
    } catch {
      /* bukan JSON */
    }
    throw new Error(`Google Drive ${res.status}: ${String(msg).slice(0, 300)}`);
  }
  return res;
}

const escapeQ = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

export async function findOrCreateFolder(name, parentId) {
  const q = `name = '${escapeQ(name)}' and mimeType = '${FOLDER_MIME}' and trashed = false` +
    (parentId ? ` and '${escapeQ(parentId)}' in parents` : '');
  const res = await api('GET', `${API}/files?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1', spaces: 'drive' })}`);
  const { files } = await res.json();
  if (files?.[0]?.id) return files[0].id;
  return createFolder(name, parentId);
}

export async function createFolder(name, parentId) {
  const res = await api('POST', `${API}/files?fields=id`, {
    json: { name, mimeType: FOLDER_MIME, ...(parentId ? { parents: [parentId] } : {}) },
  });
  return (await res.json()).id;
}

export function md5File(path) {
  return new Promise((ok, fail) => {
    const h = createHash('md5');
    createReadStream(path).on('data', (d) => h.update(d)).on('error', fail).on('end', () => ok(h.digest('hex')));
  });
}

/** Upload resumable (satu PUT, file dibaca dari disk). Return { id, md5Checksum, size }. */
export async function uploadFile(path, name, parentId, mimeType = 'application/octet-stream') {
  const size = statSync(path).size;
  const start = await api('POST', `${UPLOAD}?uploadType=resumable&fields=id,md5Checksum,size`, {
    json: { name, parents: [parentId] },
    headers: { 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(size) },
  });
  const location = start.headers.get('location');
  if (!location) throw new Error('Google Drive tidak memberi URL upload');
  const res = await fetch(location, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType, 'Content-Length': String(size) },
    body: await openAsBlob(path, { type: mimeType }),
    signal: AbortSignal.timeout(2 * 60 * 60 * 1000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.id) throw new Error(`Upload ${name} gagal: ${json.error?.message || `HTTP ${res.status}`}`);
  return json;
}

/** Upload lalu cocokkan MD5 + ukuran dengan file lokal. Melempar error bila tidak sama. */
export async function uploadVerified(path, name, parentId, mimeType) {
  const [localMd5, uploaded] = await Promise.all([md5File(path), uploadFile(path, name, parentId, mimeType)]);
  const size = statSync(path).size;
  if (uploaded.md5Checksum !== localMd5 || Number(uploaded.size) !== size) {
    throw new Error(`Verifikasi ${name} gagal (md5 ${uploaded.md5Checksum} vs ${localMd5}, size ${uploaded.size} vs ${size})`);
  }
  return uploaded;
}

export const folderUrl = (id) => `https://drive.google.com/drive/folders/${id}`;
