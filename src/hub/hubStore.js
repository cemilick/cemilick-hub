// Tabel Render Hub di database yang sama dengan antrean bot.
export function createHubStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS render_jobs (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      slug             TEXT NOT NULL,
      title            TEXT,
      format           TEXT NOT NULL DEFAULT 'explain',
      caption          TEXT NOT NULL DEFAULT '',
      status           TEXT NOT NULL DEFAULT 'QUEUED',  -- QUEUED|RENDERING|RENDERED|FAILED|CANCELLED
      progress         REAL NOT NULL DEFAULT 0,
      eta_sec          INTEGER,
      error            TEXT,
      dir              TEXT NOT NULL,
      video_path       TEXT,
      video_bytes      INTEGER,
      duration         REAL,
      queue_id         INTEGER,
      fb_video_id      TEXT,
      posted_at        TEXT,
      archive_status   TEXT,                            -- NULL|ARCHIVING|ARCHIVED|ARCHIVE_FAILED
      archive_error    TEXT,
      archived_at      TEXT,
      drive_folder_url TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
      render_started_at TEXT,
      rendered_at      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON render_jobs (status, id);

    CREATE TABLE IF NOT EXISTS hub_tokens (
      day        TEXT PRIMARY KEY,
      token      TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS hub_sessions (
      id_hash    TEXT PRIMARY KEY,
      ip         TEXT,
      ua         TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen  TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
  `);

  const q = {
    insertJob: db.prepare(`INSERT INTO render_jobs (slug, title, format, caption, dir)
      VALUES (:slug, :title, :format, :caption, :dir) RETURNING *`),
    getJob: db.prepare(`SELECT j.*, f.status AS queue_status, f.scheduled_date, f.error_message AS queue_error
      FROM render_jobs j LEFT JOIN fb_queue f ON f.id = j.queue_id WHERE j.id = ?`),
    listJobs: db.prepare(`SELECT j.*, f.status AS queue_status, f.scheduled_date, f.error_message AS queue_error
      FROM render_jobs j LEFT JOIN fb_queue f ON f.id = j.queue_id
      ORDER BY j.id DESC LIMIT 300`),
    claimRender: db.prepare(`UPDATE render_jobs
      SET status = 'RENDERING', progress = 0, eta_sec = NULL, error = NULL,
          render_started_at = datetime('now'), updated_at = datetime('now')
      WHERE id = (SELECT id FROM render_jobs WHERE status = 'QUEUED' ORDER BY id LIMIT 1)
      RETURNING *`),
    setProgress: db.prepare(`UPDATE render_jobs SET progress = :progress, eta_sec = :eta, updated_at = datetime('now') WHERE id = :id`),
    setRendered: db.prepare(`UPDATE render_jobs SET status = 'RENDERED', progress = 1, eta_sec = 0, video_path = :videoPath,
      video_bytes = :bytes, duration = :duration, rendered_at = datetime('now'), updated_at = datetime('now') WHERE id = :id`),
    setStatus: db.prepare(`UPDATE render_jobs SET status = :status, error = :error, updated_at = datetime('now') WHERE id = :id`),
    requeue: db.prepare(`UPDATE render_jobs SET status = 'QUEUED', progress = 0, error = NULL, updated_at = datetime('now')
      WHERE id = ? AND status IN ('FAILED','CANCELLED','RENDERED') AND format <> 'studio' AND queue_id IS NULL AND posted_at IS NULL`),
    cancelQueued: db.prepare(`UPDATE render_jobs SET status = 'CANCELLED', updated_at = datetime('now') WHERE id = ? AND status = 'QUEUED'`),
    recoverRendering: db.prepare(`UPDATE render_jobs SET status = 'QUEUED', progress = 0, updated_at = datetime('now')
      WHERE status = 'RENDERING' AND format <> 'studio' RETURNING id`),
    // job 'studio' dirender oleh Claude di proyek Studio, bukan oleh worker
    startExternal: db.prepare(`UPDATE render_jobs SET status = 'RENDERING', progress = 0, eta_sec = NULL, error = NULL,
      render_started_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`),
    listExternalRendering: db.prepare(`SELECT * FROM render_jobs WHERE status = 'RENDERING' AND format = 'studio' ORDER BY id`),
    setCaption: db.prepare(`UPDATE render_jobs SET caption = :caption, updated_at = datetime('now') WHERE id = :id`),
    setQueue: db.prepare(`UPDATE render_jobs SET queue_id = :queueId, updated_at = datetime('now') WHERE id = :id`),
    setPosted: db.prepare(`UPDATE render_jobs SET fb_video_id = :videoId, posted_at = datetime('now'), updated_at = datetime('now') WHERE id = :id`),
    setArchive: db.prepare(`UPDATE render_jobs SET archive_status = :status, archive_error = :error,
      drive_folder_url = COALESCE(:url, drive_folder_url),
      archived_at = CASE WHEN :status = 'ARCHIVED' THEN datetime('now') ELSE archived_at END,
      updated_at = datetime('now') WHERE id = :id`),
    claimArchive: db.prepare(`UPDATE render_jobs SET archive_status = 'ARCHIVING', archive_error = NULL, updated_at = datetime('now')
      WHERE id = ? AND posted_at IS NOT NULL AND (archive_status IS NULL OR archive_status = 'ARCHIVE_FAILED') RETURNING *`),
    dueArchive: db.prepare(`SELECT id FROM render_jobs WHERE posted_at IS NOT NULL
      AND posted_at <= datetime('now', :age) AND (archive_status IS NULL OR archive_status = 'ARCHIVE_FAILED')
      AND (archive_status IS NULL OR updated_at <= datetime('now', '-1 hours')) ORDER BY id`),
    recoverArchiving: db.prepare(`UPDATE render_jobs SET archive_status = 'ARCHIVE_FAILED', archive_error = 'terhenti (restart)'
      WHERE archive_status = 'ARCHIVING'`),
    deleteJob: db.prepare(`DELETE FROM render_jobs WHERE id = ? AND status <> 'RENDERING' AND queue_id IS NULL AND posted_at IS NULL`),

    getToken: db.prepare('SELECT token FROM hub_tokens WHERE day = ?'),
    putToken: db.prepare('INSERT OR REPLACE INTO hub_tokens (day, token) VALUES (?, ?)'),
    pruneTokens: db.prepare('DELETE FROM hub_tokens WHERE day < ?'),

    insertSession: db.prepare(`INSERT INTO hub_sessions (id_hash, ip, ua, expires_at)
      VALUES (:idHash, :ip, :ua, datetime('now', :ttl))`),
    getSession: db.prepare(`SELECT * FROM hub_sessions WHERE id_hash = ? AND expires_at > datetime('now')`),
    touchSession: db.prepare(`UPDATE hub_sessions SET last_seen = datetime('now') WHERE id_hash = ?`),
    deleteSession: db.prepare('DELETE FROM hub_sessions WHERE id_hash = ?'),
    deleteAllSessions: db.prepare('DELETE FROM hub_sessions'),
    pruneSessions: db.prepare(`DELETE FROM hub_sessions WHERE expires_at <= datetime('now')`),
    countSessions: db.prepare(`SELECT COUNT(*) AS n FROM hub_sessions WHERE expires_at > datetime('now')`),

    getKv: db.prepare('SELECT value FROM kv WHERE key = ?'),
    setKv: db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)'),
  };

  return {
    createJob: (job) => q.insertJob.get(job),
    getJob: (id) => q.getJob.get(id) ?? null,
    listJobs: () => q.listJobs.all(),
    claimRender: () => q.claimRender.get() ?? null,
    setProgress: (id, progress, eta) => q.setProgress.run({ id, progress, eta }),
    setRendered: (id, { videoPath, bytes, duration }) => q.setRendered.run({ id, videoPath, bytes, duration }),
    setStatus: (id, status, error = null) => q.setStatus.run({ id, status, error }),
    requeue: (id) => Number(q.requeue.run(id).changes) > 0,
    cancelQueued: (id) => Number(q.cancelQueued.run(id).changes) > 0,
    recoverRendering: () => q.recoverRendering.all(),
    startExternal: (id) => q.startExternal.run(id),
    listExternalRendering: () => q.listExternalRendering.all(),
    setCaption: (id, caption) => q.setCaption.run({ id, caption }),
    setQueue: (id, queueId) => q.setQueue.run({ id, queueId }),
    setPosted: (id, videoId) => q.setPosted.run({ id, videoId }),
    setArchive: (id, status, { error = null, url = null } = {}) => q.setArchive.run({ id, status, error, url }),
    claimArchive: (id) => q.claimArchive.get(id) ?? null,
    dueArchive: (days) => q.dueArchive.all({ age: `-${days} days` }).map((r) => r.id),
    recoverArchiving: () => q.recoverArchiving.run(),
    deleteJob: (id) => Number(q.deleteJob.run(id).changes) > 0,

    getToken: (day) => q.getToken.get(day)?.token ?? null,
    putToken: (day, token) => q.putToken.run(day, token),
    pruneTokens: (beforeDay) => q.pruneTokens.run(beforeDay),

    insertSession: (s) => q.insertSession.run(s),
    getSession: (idHash) => q.getSession.get(idHash) ?? null,
    touchSession: (idHash) => q.touchSession.run(idHash),
    deleteSession: (idHash) => q.deleteSession.run(idHash),
    deleteAllSessions: () => Number(q.deleteAllSessions.run().changes),
    pruneSessions: () => q.pruneSessions.run(),
    countSessions: () => q.countSessions.get().n,

    getKv: (key) => q.getKv.get(key)?.value ?? null,
    setKv: (key, value) => q.setKv.run(key, value),
  };
}
