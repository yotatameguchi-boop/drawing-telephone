/**
 * SQLite schema of a RoomDO. Every piece of room state lives here, so a
 * hibernated or evicted object resumes exactly where it stopped.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    order_index INTEGER NOT NULL UNIQUE,
    joined_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS entries (
    round INTEGER NOT NULL,
    chain INTEGER NOT NULL,
    player_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    timed_out INTEGER NOT NULL DEFAULT 0,
    submitted_at INTEGER NOT NULL,
    PRIMARY KEY (round, chain)
  );
  CREATE TABLE IF NOT EXISTS strokes (
    seq INTEGER PRIMARY KEY,
    round INTEGER NOT NULL,
    chain INTEGER NOT NULL,
    player_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    segments TEXT NOT NULL,
    point_count INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS strokes_by_chain ON strokes (round, chain, seq);
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS used_tickets (
    nonce TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS completion (
    completion_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    enqueued INTEGER NOT NULL DEFAULT 0,
    enqueue_attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at INTEGER NOT NULL
  );
  `,
  // v2: teams, per-team event streams and voting.
  `
  ALTER TABLE players ADD COLUMN team INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE stream_events (
    stream INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (stream, seq)
  );
  INSERT INTO stream_events (stream, seq, type, body, at) SELECT 0, seq, type, body, at FROM events;
  DROP TABLE events;
  -- seq is per stream now, so strokes get their own row id (ordering key).
  CREATE TABLE strokes_v2 (
    id INTEGER PRIMARY KEY,
    seq INTEGER NOT NULL,
    round INTEGER NOT NULL,
    chain INTEGER NOT NULL,
    player_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    segments TEXT NOT NULL,
    point_count INTEGER NOT NULL
  );
  INSERT INTO strokes_v2 (id, seq, round, chain, player_id, batch_id, segments, point_count)
    SELECT seq, seq, round, chain, player_id, batch_id, segments, point_count FROM strokes;
  DROP TABLE strokes;
  ALTER TABLE strokes_v2 RENAME TO strokes;
  CREATE INDEX strokes_by_chain ON strokes (round, chain, id);
  -- Judgments of other teams' chains: did the message get through?
  CREATE TABLE votes (
    voter_id TEXT NOT NULL,
    chain INTEGER NOT NULL,
    success INTEGER NOT NULL,
    voted_at INTEGER NOT NULL,
    PRIMARY KEY (voter_id, chain)
  );
  `,
];

export function migrate(sql: SqlStorage): void {
  sql.exec("CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)");
  const row = sql.exec<{ version: number }>("SELECT version FROM _schema").toArray()[0];
  let version = row?.version ?? 0;
  if (!row) sql.exec("INSERT INTO _schema (version) VALUES (0)");
  while (version < MIGRATIONS.length) {
    sql.exec(MIGRATIONS[version]!);
    version += 1;
    sql.exec("UPDATE _schema SET version = ?", version);
  }
}
