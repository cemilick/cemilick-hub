import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { addDays } from './time.js';

// Status yang "memakan" slot jadwal harian. FAILED tidak, supaya slotnya bisa dipakai lagi.
const SLOT_STATUSES = "('PENDING','PROCESSING','POSTED')";
const HISTORY_KEEP = 100;

export function createStore(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS user_states (
      chat_id       TEXT PRIMARY KEY,
      step          TEXT NOT NULL DEFAULT 'IDLE',
      drive_file_id TEXT,
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS fb_queue (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id        TEXT NOT NULL,
      drive_file_id  TEXT NOT NULL,
      caption        TEXT NOT NULL,
      scheduled_date TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'PENDING',
      attempts       INTEGER NOT NULL DEFAULT 0,
      fb_video_id    TEXT,
      error_message  TEXT,
      posted_date    TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      posted_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_queue_status_date ON fb_queue (status, scheduled_date, id);
    CREATE INDEX IF NOT EXISTS idx_queue_posted_date ON fb_queue (posted_date);

    CREATE TABLE IF NOT EXISTS chat_history (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id    TEXT NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_history_chat ON chat_history (chat_id, id);
  `);

  // Migrasi: item antrean bisa berasal dari Render Hub (file lokal) selain dari Google Drive.
  const queueCols = new Set(db.prepare('PRAGMA table_info(fb_queue)').all().map((c) => c.name));
  if (!queueCols.has('local_path')) db.exec('ALTER TABLE fb_queue ADD COLUMN local_path TEXT');
  if (!queueCols.has('render_job_id')) db.exec('ALTER TABLE fb_queue ADD COLUMN render_job_id INTEGER');

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const q = {
    getState: db.prepare('SELECT step, drive_file_id FROM user_states WHERE chat_id = ?'),
    setState: db.prepare(`
      INSERT INTO user_states (chat_id, step, drive_file_id, updated_at)
      VALUES (:chatId, :step, :driveFileId, datetime('now'))
      ON CONFLICT (chat_id) DO UPDATE SET
        step = excluded.step,
        drive_file_id = excluded.drive_file_id,
        updated_at = excluded.updated_at
    `),
    lastSlot: db.prepare(`SELECT MAX(scheduled_date) AS last FROM fb_queue WHERE status IN ${SLOT_STATUSES}`),
    insertQueue: db.prepare(`
      INSERT INTO fb_queue (chat_id, drive_file_id, caption, scheduled_date, local_path, render_job_id)
      VALUES (:chatId, :driveFileId, :caption, :scheduledDate, :localPath, :renderJobId)
    `),
    insertProcessing: db.prepare(`
      INSERT INTO fb_queue (chat_id, drive_file_id, caption, scheduled_date, local_path, render_job_id, status, attempts)
      VALUES (:chatId, '', :caption, :today, :localPath, :renderJobId, 'PROCESSING', 1)
      RETURNING *
    `),
    postedOn: db.prepare('SELECT 1 FROM fb_queue WHERE posted_date = ? LIMIT 1'),
    activeForJob: db.prepare(`SELECT id, status, scheduled_date FROM fb_queue
      WHERE render_job_id = ? AND status IN ('PENDING','PROCESSING','POSTED') ORDER BY id DESC LIMIT 1`),
    listActive: db.prepare(`
      SELECT id, scheduled_date, status, caption, attempts, error_message
      FROM fb_queue
      WHERE status IN ('PENDING','PROCESSING','FAILED')
      ORDER BY scheduled_date, id
      LIMIT 30
    `),
    getItem: db.prepare('SELECT * FROM fb_queue WHERE id = ?'),
    deleteItem: db.prepare("DELETE FROM fb_queue WHERE id = ? AND status IN ('PENDING','FAILED')"),
    reschedule: db.prepare(`
      UPDATE fb_queue
      SET status = 'PENDING', attempts = 0, error_message = NULL,
          scheduled_date = :scheduledDate, updated_at = datetime('now')
      WHERE id = :id
    `),
    // Satu statement = atomik: ambil 1 item jatuh tempo, kecuali hari ini sudah ada yang tayang.
    claimDue: db.prepare(`
      UPDATE fb_queue
      SET status = 'PROCESSING', attempts = attempts + 1, updated_at = datetime('now')
      WHERE id = (
        SELECT id FROM fb_queue
        WHERE status = 'PENDING' AND scheduled_date <= :today
        ORDER BY scheduled_date, id
        LIMIT 1
      )
      AND NOT EXISTS (SELECT 1 FROM fb_queue WHERE posted_date = :today)
      RETURNING *
    `),
    markPosted: db.prepare(`
      UPDATE fb_queue
      SET status = 'POSTED', fb_video_id = :fbVideoId, posted_date = :postedDate,
          posted_at = datetime('now'), updated_at = datetime('now'), error_message = NULL
      WHERE id = :id
    `),
    markFailed: db.prepare(`
      UPDATE fb_queue
      SET status = CASE WHEN attempts >= :maxAttempts THEN 'FAILED' ELSE 'PENDING' END,
          error_message = :message, updated_at = datetime('now')
      WHERE id = :id
      RETURNING status
    `),
    recoverInterrupted: db.prepare(`
      UPDATE fb_queue
      SET status = 'FAILED', updated_at = datetime('now'),
          error_message = 'Proses terhenti di tengah jalan (bot restart). Cek Page FB dulu; kalau belum tayang, pakai /retry.'
      WHERE status = 'PROCESSING'
      RETURNING id, chat_id
    `),
    addHistory: db.prepare('INSERT INTO chat_history (chat_id, role, content) VALUES (?, ?, ?)'),
    pruneHistory: db.prepare(`
      DELETE FROM chat_history
      WHERE chat_id = :chatId AND id NOT IN (
        SELECT id FROM chat_history WHERE chat_id = :chatId ORDER BY id DESC LIMIT :keep
      )
    `),
    getHistory: db.prepare(`
      SELECT role, content FROM (
        SELECT id, role, content FROM chat_history WHERE chat_id = ? ORDER BY id DESC LIMIT ?
      ) ORDER BY id ASC
    `),
    clearHistory: db.prepare('DELETE FROM chat_history WHERE chat_id = ?'),
  };

  // Aturan jadwal: belum ada jadwal hari ini/ke depan -> hari ini; selain itu -> jadwal terakhir + 1 hari.
  function nextSlot(today) {
    const { last } = q.lastSlot.get();
    return !last || last < today ? today : addDays(last, 1);
  }

  return {
    getState(chatId) {
      const row = q.getState.get(chatId);
      return { step: row?.step ?? 'IDLE', driveFileId: row?.drive_file_id ?? null };
    },

    setState(chatId, step, driveFileId = null) {
      q.setState.run({ chatId, step, driveFileId });
    },

    enqueue({ chatId, driveFileId = '', caption, localPath = null, renderJobId = null }, today) {
      return tx(() => {
        const scheduledDate = nextSlot(today);
        const { lastInsertRowid } = q.insertQueue.run({ chatId, driveFileId, caption, scheduledDate, localPath, renderJobId });
        q.setState.run({ chatId, step: 'IDLE', driveFileId: null });
        return { id: Number(lastInsertRowid), scheduledDate };
      });
    },

    /** Item langsung PROCESSING untuk "Publish sekarang" (melewati jadwal 19:00). */
    insertProcessing({ chatId, caption, localPath, renderJobId }, today) {
      return q.insertProcessing.get({ chatId, caption, today, localPath, renderJobId });
    },

    postedOn(date) {
      return Boolean(q.postedOn.get(date));
    },

    /** Item antrean yang masih aktif/sudah tayang untuk satu render job (cegah publish dobel). */
    activeForJob(renderJobId) {
      return q.activeForJob.get(renderJobId) ?? null;
    },

    listActive() {
      return q.listActive.all();
    },

    deleteItem(id) {
      return Number(q.deleteItem.run(id).changes) > 0;
    },

    /** Item FAILED dijadwalkan ulang ke slot kosong berikutnya. Return tanggal baru atau null. */
    retryItem(id, today) {
      return tx(() => {
        const item = q.getItem.get(id);
        if (!item || item.status !== 'FAILED') return null;
        const scheduledDate = nextSlot(today);
        q.reschedule.run({ id, scheduledDate });
        return scheduledDate;
      });
    },

    claimDue(today) {
      return q.claimDue.get({ today }) ?? null;
    },

    markPosted(id, fbVideoId, postedDate) {
      q.markPosted.run({ id, fbVideoId, postedDate });
    },

    /** Return status akhir: 'PENDING' (akan dicoba lagi) atau 'FAILED'. */
    markFailed(id, message, maxAttempts) {
      return q.markFailed.get({ id, message: String(message).slice(0, 1000), maxAttempts })?.status;
    },

    recoverInterrupted() {
      return q.recoverInterrupted.all();
    },

    addHistory(chatId, role, content) {
      q.addHistory.run(chatId, role, content);
      q.pruneHistory.run({ chatId, keep: HISTORY_KEEP });
    },

    getHistory(chatId, limit) {
      return q.getHistory.all(chatId, limit).map(({ role, content }) => ({ role, content }));
    },

    clearHistory(chatId) {
      q.clearHistory.run(chatId);
    },

    db,
    tx,

    close() {
      db.close();
    },
  };
}
