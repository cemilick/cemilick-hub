// Uji koneksi arsip Google Drive tanpa menyentuh Facebook:
//   npm run drive:test  (scripts/drive-check.js)
// Membuat/menemukan folder arsip, upload file kecil, cocokkan MD5, lalu menghapus file uji itu.
process.env.TELEGRAM_BOT_TOKEN ||= 'unused';
process.env.GROQ_API_KEY ||= 'unused';
const { writeFileSync, rmSync, mkdtempSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { config } = await import('../src/config.js');
const gd = await import('../src/hub/gdrive.js');

if (!gd.driveConfigured()) {
  console.error('✖ GOOGLE_OAUTH_CLIENT_ID / SECRET / REFRESH_TOKEN belum lengkap di .env');
  process.exit(1);
}
const dir = mkdtempSync(join(tmpdir(), 'drive-test-'));
const file = join(dir, 'tes-arsip.txt');
writeFileSync(file, `Tes arsip Render Hub ${new Date().toISOString()}\n`);
try {
  const root = await gd.findOrCreateFolder(config.google.archiveFolderName);
  console.log(`✔ Folder arsip: ${gd.folderUrl(root)}`);
  const up = await gd.uploadVerified(file, 'tes-arsip.txt', root, 'text/plain');
  console.log(`✔ Upload + verifikasi MD5 cocok (${up.md5Checksum})`);
  const { token } = await (async () => {
    const { OAuth2Client } = await import('google-auth-library');
    const c = new OAuth2Client(config.google.clientId, config.google.clientSecret);
    c.setCredentials({ refresh_token: config.google.refreshToken });
    return c.getAccessToken();
  })();
  const del = await fetch(`https://www.googleapis.com/drive/v3/files/${up.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  console.log(del.ok ? '✔ File uji dihapus dari Drive' : `⚠ File uji tidak terhapus (HTTP ${del.status}), hapus manual`);
  console.log('\nGoogle Drive siap dipakai Render Hub.');
} catch (err) {
  console.error(`✖ ${err.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
