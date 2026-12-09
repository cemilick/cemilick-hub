import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { todayIn } from '../time.js';

const MAX_FAILS = 5;
const BLOCK_MS = 15 * 60 * 1000;
export const COOKIE_NAME = 'hub_sid';

const sha256 = (s) => createHash('sha256').update(s).digest();

/**
 * Token login harian + sesi cookie.
 * - Token 32 karakter acak (192 bit), berganti tiap pergantian hari di zona TZ. Hanya token hari ini yang berlaku.
 * - Login sukses -> sesi acak (yang disimpan di DB hanya hash-nya), berlaku sessionDays hari,
 *   tidak ikut hangus saat token berganti.
 * - Rate limit per IP: MAX_FAILS gagal -> blokir BLOCK_MS.
 */
export function createAuth(hubStore, { timezone, sessionDays, onRotate = () => {} }) {
  const fails = new Map(); // ip -> { count, until }

  function currentToken() {
    const day = todayIn(timezone);
    let token = hubStore.getToken(day);
    let rotated = false;
    if (!token) {
      token = randomBytes(24).toString('base64url');
      hubStore.putToken(day, token);
      hubStore.pruneTokens(day);
      rotated = true;
    }
    return { day, token, rotated };
  }

  /** Dipanggil berkala: buat token baru saat hari berganti lalu kirim lewat onRotate. */
  function checkRotation() {
    const t = currentToken();
    if (t.rotated) onRotate(t);
    hubStore.pruneSessions();
    return t;
  }

  function blockedFor(ip) {
    const f = fails.get(ip);
    if (!f || !f.until) return 0;
    const left = f.until - Date.now();
    if (left <= 0) {
      fails.delete(ip);
      return 0;
    }
    return left;
  }

  /** Return { ok: true, sid } | { ok: false, reason, retryAfterMs? } */
  function login(input, { ip, ua }) {
    const wait = blockedFor(ip);
    if (wait) return { ok: false, reason: 'blocked', retryAfterMs: wait };

    const { token } = currentToken();
    const ok = typeof input === 'string' && input.length > 0 && input.length < 200 && timingSafeEqual(sha256(input.trim()), sha256(token));
    if (!ok) {
      const f = fails.get(ip) ?? { count: 0, until: 0 };
      f.count += 1;
      if (f.count >= MAX_FAILS) {
        f.until = Date.now() + BLOCK_MS;
        f.count = 0;
      }
      fails.set(ip, f);
      return { ok: false, reason: f.until ? 'blocked' : 'invalid', retryAfterMs: f.until ? BLOCK_MS : undefined };
    }
    fails.delete(ip);
    const sid = randomBytes(32).toString('base64url');
    hubStore.insertSession({
      idHash: sha256(sid).toString('hex'),
      ip: String(ip).slice(0, 64),
      ua: String(ua ?? '').slice(0, 300),
      ttl: `+${sessionDays} days`,
    });
    return { ok: true, sid };
  }

  function session(sid) {
    if (!sid || sid.length > 100) return null;
    const idHash = sha256(sid).toString('hex');
    const s = hubStore.getSession(idHash);
    if (s) hubStore.touchSession(idHash);
    return s;
  }

  const logout = (sid) => sid && hubStore.deleteSession(sha256(sid).toString('hex'));
  const logoutAll = () => hubStore.deleteAllSessions();

  return { currentToken, checkRotation, login, session, logout, logoutAll };
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
