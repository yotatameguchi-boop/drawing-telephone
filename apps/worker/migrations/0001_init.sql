-- Active room lookup: public room code -> Durable Object id.
-- Codes are reusable once expired; the DO id is never exposed to clients.
CREATE TABLE rooms (
  code TEXT PRIMARY KEY,
  do_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One row per finished game, keyed by the idempotency key `completion_id`.
CREATE TABLE games (
  completion_id TEXT PRIMARY KEY,
  room_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  player_count INTEGER NOT NULL,
  round_count INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  archive_key TEXT,
  archived_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX games_finished_at ON games (finished_at DESC);
CREATE INDEX games_room_code ON games (room_code, finished_at DESC);
CREATE INDEX games_status ON games (status, updated_at);

-- Participants: the token hash authorizes result viewing.
CREATE TABLE game_players (
  completion_id TEXT NOT NULL REFERENCES games (completion_id),
  player_id TEXT NOT NULL,
  name TEXT NOT NULL,
  player_order INTEGER NOT NULL,
  token_hash TEXT NOT NULL,
  PRIMARY KEY (completion_id, player_id)
);
CREATE INDEX game_players_name ON game_players (name);

-- Searchable metadata of every turn. Drawings live in R2 (`image_key`).
CREATE TABLE game_entries (
  completion_id TEXT NOT NULL REFERENCES games (completion_id),
  chain_index INTEGER NOT NULL,
  round_index INTEGER NOT NULL,
  player_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('write', 'draw', 'guess')),
  text TEXT,
  image_key TEXT,
  timed_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (completion_id, chain_index, round_index)
);
