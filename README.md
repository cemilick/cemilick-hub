# bot-telegram

Bot Telegram (Node.js) untuk:

1. **Antrean upload Reels ke Facebook Page**: `/upload`, lalu link Google Drive, lalu caption. Video masuk antrean dengan aturan **maksimal 1 tayang per hari**.
2. **Chat AI via Groq**: pesan biasa di luar alur upload dijawab AI, dengan memori percakapan per chat.
3. **Render Hub** (web): unggah zip proyek dari laptop, render 1080×1920 di server lewat antrean, preview, lalu **Publish sekarang** atau **Antrekan**. Video yang sudah tayang diarsip ke Google Drive lalu dihapus dari server. Lihat bagian [Render Hub](#render-hub).

Semua dalam satu service: long polling Telegram, SQLite (`node:sqlite` bawaan Node), dan scheduler internal. n8n tidak dipakai di alur ini.

## Alur

```
Telegram ──long polling──► bot.js
                            ├── /upload ─► state machine (user_states) ─► enqueue (fb_queue, transaksi)
                            └── chat biasa ─► Groq (chat_history)
scheduler.js (tiap N menit, mulai PUBLISH_TIME)
   └── claim 1 item PENDING jadwal <= hari ini (skip bila hari ini sudah ada yang tayang)
        ├── download Drive (stream ke ./tmp)
        ├── Reels API: start → rupload → finish (PUBLISHED)
        ├── POSTED / retry / FAILED
        ├── hapus file tmp
        └── notif ke Telegram
```

**Aturan jadwal:** ambil `MAX(scheduled_date)` dari item PENDING/PROCESSING/POSTED. Kalau belum ada atau tanggalnya sudah lewat, jadwalnya hari ini. Kalau tidak, jadwalnya tanggal itu + 1 hari. Item FAILED tidak memakai slot.

## Setup

Butuh **Node.js >= 22.13** (untuk `node:sqlite` dan `--env-file`).

```bash
npm install
cp .env.example .env   # lalu isi
npm start              # atau: npm run dev (auto-reload)
npm test               # unit test logika antrean
```

Isi `.env`:

| Variabel | Keterangan |
|---|---|
| `TELEGRAM_BOT_TOKEN` | dari @BotFather |
| `ALLOWED_CHAT_IDS` | chat ID yang diizinkan, pisahkan dengan koma. Kosongkan dulu, kirim pesan ke bot, nanti bot membalas chat ID kamu. |
| `GROQ_API_KEY`, `GROQ_MODEL` | key Groq dan nama model |
| `FB_PAGE_ID`, `FB_PAGE_ACCESS_TOKEN` | Page Access Token tanpa kedaluwarsa (izin `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`) |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | opsional, untuk file Drive privat. Tanpa ini, file harus dibagikan "Anyone with the link". |
| `PUBLISH_TIME` | jam tayang harian (WIB), default `19:00` |

### Penting: bentrok dengan n8n

Telegram hanya mengizinkan **satu** penerima update per bot token. Saat start, grammY menghapus webhook yang terdaftar. Jadi **nonaktifkan workflow Telegram Trigger di n8n** untuk token ini. Kalau tidak, n8n akan mendaftarkan webhook-nya lagi dan bot ini berhenti menerima pesan. Cara lain: pakai bot token terpisah.

## Deploy di server (PM2)

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save
```

Folder `data/` (SQLite) dan `.env` harus persisten dan di-backup.

## Perintah bot

`/upload [link]`, `/antrean`, `/hapus <id>`, `/retry <id>`, `/batal`, `/reset` (hapus memori AI), `/token` (token login Render Hub hari ini), `/logoutall` (keluarkan semua sesi Render Hub), `/help`

## Catatan

- Upload memakai **Reels Publishing API** (`/{page-id}/video_reels`), hanya untuk Facebook Page, bukan profil pribadi.
- Syarat video Reels: MP4 9:16, durasi 3–90 detik, resolusi minimal 540×960 (disarankan 1080×1920), 24–60 fps. Batas API: 30 Reels per 24 jam.
- Setelah tahap `finish` sukses, item langsung ditandai POSTED. Error sesudahnya tidak memicu upload ulang, jadi tidak ada risiko tayang dobel.
- Kalau bot mati di tengah upload, item ditandai FAILED (tidak diulang otomatis) supaya tidak tayang dua kali. Cek Page dulu, lalu `/retry <id>` kalau belum tayang.

## Render Hub

```
LAPTOP: research → naskah → narasi → preview 540p
   npm run hub:pack -- <slug> [--upload]   → contents/<slug>/<slug>-hub.zip
SERVER (web, lewat Cloudflare Tunnel):
   upload zip → antrean render (1 job sekaligus, prioritas rendah) → 1080×1920 + audio
   → preview → [Publish sekarang] / [Antrekan PUBLISH_TIME] → tayang di Facebook
   → [📦 Arsipkan sekarang] atau otomatis ARCHIVE_AFTER_DAYS (3) hari → Google Drive (cek MD5) → hapus lokal
```

### Generate Video

Menu **Generate Video** (submenu bisa dilipat) berisi:

- **Generate from Scratch**: pilih jenis video (skill), tulis ide, lalu Claude mengerjakan naskah sampai preview.
- **Continue Previous Project**: daftar semua proyek Studio dengan pencarian judul; klik untuk melanjutkan chat-nya.
- **Render Final Video**: antrean render (upload zip `hub:pack` atau dari tombol Render final).

**Render final selalu HD** (1080×1920, atau 1920×1080 untuk video 16:9). Tombol **🎞️ Render final** di proyek Studio membuka konfirmasi, lalu:

- **Explainer 3D**: server menjalankan `hub:pack` dan memasukkan proyek ke antrean worker (GPU server).
- **Skill lain** (Rani & Reno, horor, pixel, what-if): **tanpa Claude**. Job masuk antrean yang sama, lalu worker menjalankan skrip render final skill di root FBPRO (`.venv` Python, `topics/<slug>.json --stage render`, HD; what-if: `node render.mjs` + ffmpeg 1080×1920). Hasil `contents/<slug>/video/<slug>.mp4` disalin ke job beserta caption-nya. Batalkan/Render lagi/Publish sama seperti job biasa.

Selama job render final masih antre atau dirender, chat, upload audio, dan **Hapus proyek** di proyek Studio-nya dikunci (UI dan server, HTTP 423). Kunci terbuka saat job selesai, gagal, dibatalkan, atau dihapus.

### Studio (Generate from Scratch)

Membuat video langsung dari web memakai skill Claude Code di proyek FBPRO (Rani & Reno, Explainer 3D, Horor paper-cut, Pixel series, 3D "what if"):

```
pilih skill → tulis ide → Claude menganalisis + menulis naskah (narasi.txt tampil di chat)
→ unggah .wav lewat 📎 → Claude impor audio, bangun adegan, render preview (video tampil di chat)
→ revisi lewat chat → "render final"
```

- **Mesin AI per proyek** (dipilih di header proyek):
  - **opencode (utama)**: tiap proyek = satu sesi `opencode run --format json --session <id>` di `STUDIO_DIR` (default `~/projects/FBPRO`). Siapkan di server: pasang opencode, `opencode auth login`, isi `OPENCODE_MODEL` (format `provider/model`, lihat `opencode models`). opencode memuat `.claude/skills` sendiri; agen `.claude/agents/*.md` disalin otomatis ke `.opencode/agents/` saat Hub start. Aturan Studio dikirim lewat `OPENCODE_CONFIG_CONTENT` (instructions), dialog pertanyaan dimatikan, izin tool disetujui otomatis (`--auto`).
  - **Akun Claude Code (cadangan)**: folder di `~/claude-instances` (`bash instance-sync.sh <instance>` dari laptop), satu sesi `claude -p` dilanjutkan dengan `--resume`.
  - Ganti mesin di tengah proyek: antar akun Claude transkripnya ikut dipindah; dari/ke opencode, mesin baru memulai sesi baru dengan ringkasan riwayat chat dan daftar file proyek.
  - Cek opencode di server: `npm run studio:check` (versi, tool call sungguhan, skill & agen terlihat).
- Riwayat chat tersimpan di `HUB_DIR/studio/<id>.json`; audio unggahan di `STUDIO_DIR/inbox/<id>/`.
- AI boleh memakai shell/baca/tulis/edit/subagent/web di folder proyek (tanpa dialog izin), karena user tidak bisa menjawab dialog dari web. Hub sudah dilindungi login token harian.
- File yang disebut AI (`contents/…`, `topics/…`, `series/…`, `briefs/…`) bisa dibuka/diputar dari web; folder lain (mis. `.env`, `.claude`) tidak bisa.
- Bila AI bekerja lebih dari 1 menit, bot mengabari lewat Telegram saat selesai.
- **Cadangan riwayat:** saat Hub start, semua `HUB_DIR/studio/*.json` disalin ke `HUB_DIR/studio-backups/<tanggal>/` (sekali per hari, 14 hari terakhir).
- **Syarat:** bot dijalankan dengan **PM2 di host** (bukan Docker), karena Studio memakai `opencode` / `claude` CLI, `~/claude-instances`, Python `.venv`, ffmpeg, dan Chromium milik host. Siapkan dari laptop: `bash fbpro-sync.sh --setup`.

### Login

- **Token harian**: 32 karakter acak, berganti tiap 00:00 WIB. Dikirim bot ke chat pertama di `ALLOWED_CHAT_IDS`; minta kapan saja dengan `/token`. Hanya token hari ini yang berlaku.
- **Sesi 7 hari**: setelah login, browser memegang cookie sesi (`HttpOnly`, `Secure`, `SameSite=Strict`). Sesi tidak ikut hangus saat token berganti. Yang disimpan di database hanya hash-nya.
- 5 kali gagal dari satu IP → blokir 15 menit. Setiap login baru dikabarkan ke Telegram.
- `Logout semua sesi` di web atau `/logoutall` di bot.

### API-only & akses lewat gateway

- Domain lama `hub.cemilick.com` dan `chat.cemilick.com` sudah tidak dipakai. Service ini sekarang **hanya API** (tanpa HTML/`public/`): `GET /healthz`, `POST /api/login` (JSON `{token}` -> `Set-Cookie hub_sid`), `POST /api/logout`, `GET /api/session`, `POST /api/logout-all`, `POST /api/chat/verify` (verifikasi sesi server-ke-server), `/api/state`, `/api/upload`, `/api/insights`, `/api/studio/*`, `/media/*`, `/api/jobs/:id/*`.
- Semua akses publik lewat gateway **`api-cemilick`** (`api.cemilick.com`): `/api/hub/*` -> hub `/api/*` (`/api/hub/media/*` -> `/media/*`), dan `/api/session` dll. Gateway mengirim `X-Hub: 1` dan membuang `Origin`/`Referer`.
- UI penuh (dashboard, generate, scratch/studio, continue, final, history) + login ada di React **`cemilick.com/hub`**; chat ada di **`cemilick.com/chat`** (service `../chat-cemilick`, AI opencode CLI). Tidak ada lagi token chat terenkripsi/iframe: identitas chat mengikuti cookie sesi gateway (`X-Chat-User` = `id_hash` sesi dari `GET /api/session`).
- `.env` hub tidak lagi butuh `CHAT_TOKEN_SECRET`/`CHAT_URL`/`CHAT_ENABLED`; `CHAT_VERIFY_SECRET` (atau fallback `CHAT_VERIFY_SECRET` hub lama) tetap dipakai untuk `/api/chat/verify`. Detail di `../api-cemilick/README.md` dan `../chat-cemilick/README.md`.

### Keamanan render

Zip hanya boleh berisi `manifest.json`, `project/` dan `audio/` dengan ekstensi yang diizinkan (tanpa path `..`, tanpa symlink). `render.mjs` dari zip **tidak** dipakai: kode adegan hanya dijalankan di dalam halaman Chromium, pengendali render milik server sendiri. Jalankan tetap di Docker.

### Arsip Google Drive

Memakai akun Google sendiri (service account tidak punya kuota Drive):

1. Google Cloud Console → buat project → aktifkan **Google Drive API**.
2. **OAuth consent screen**: tipe External, tambahkan email kamu sebagai *test user*. Ubah status ke **In production** supaya refresh token tidak kedaluwarsa tiap 7 hari (scope `drive.file` tidak butuh verifikasi).
3. **Credentials → Create OAuth client ID → Desktop app**. Isi `GOOGLE_OAUTH_CLIENT_ID` dan `GOOGLE_OAUTH_CLIENT_SECRET` di `.env`.
4. `npm run google:login` (di laptop) → `GOOGLE_OAUTH_REFRESH_TOKEN` tersimpan di `.env`. Salin ketiga baris itu ke `.env` server.
5. Uji koneksi: `npm run drive:test` (upload file kecil, cek MD5, lalu hapus lagi).

Isi folder arsip `Cemilick Render Archive/<tanggal> <slug> #<id>/`: video mp4, zip proyek, caption, log render. File di server baru dihapus bila semua file di Drive cocok MD5 + ukurannya. Kalau Drive belum terhubung, tidak ada yang dihapus.

### Deploy di server (Docker)

```bash
# di cemilick-srv, dalam folder bot-telegram
cp .env.example .env              # isi token-token, lalu:
echo "RENDER_GID=$(getent group render | cut -d: -f3)" >> .env
docker compose up -d --build
docker compose logs -f            # cari baris "WebGL: ..." saat render pertama
```

- Hub hanya terbuka di `127.0.0.1:8080`. Tambahkan ke Cloudflare Tunnel, misalnya `hub.domainkamu.com → http://localhost:8080` (bila cloudflared jalan di Docker, pakai jaringan yang sama dan `http://cemilick-bot:8080`).
- Baris `WebGL:` di log render harus menyebut **Mesa Intel HD Graphics 5500**. Kalau tertulis *SwiftShader*, render memakai CPU (jauh lebih lambat): cek `/dev/dri` dan `RENDER_GID`.
- `RENDER_ENCODER=vaapi` memakai encoder hardware Intel; uji dengan satu video dulu, kembali ke `x264` bila gagal.
- Container dibatasi `cpus: 3.0` supaya n8n tetap responsif. Hentikan PM2 lama bila sebelumnya bot dijalankan dengan PM2 (token Telegram yang sama tidak boleh dipakai dua proses).

