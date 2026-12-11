import type { ArchiveStatus, RoundKind } from "@dt/protocol";
import type { CompletionMessage } from "../archive/types";

export interface GameRow {
  completion_id: string;
  room_code: string;
  status: ArchiveStatus;
  attempts: number;
  last_error: string | null;
  player_count: number;
  round_count: number;
  started_at: number;
  finished_at: number;
  archive_key: string | null;
  archived_at: number | null;
}

export interface EntryRow {
  chain_index: number;
  round_index: number;
  player_id: string;
  kind: RoundKind;
  text: string | null;
  image_key: string | null;
  timed_out: number;
}

export interface PlayerRow {
  player_id: string;
  name: string;
  player_order: number;
}

export interface SavedEntry {
  chain: number;
  round: number;
  playerId: string;
  kind: RoundKind;
  text: string | null;
  imageKey: string | null;
  timedOut: boolean;
}

/** D1 access for finished games. Every write is idempotent per `completion_id`. */
export class GamesRepository {
  constructor(private readonly db: D1Database) {}

  async get(completionId: string): Promise<GameRow | null> {
    return this.db
      .prepare("SELECT * FROM games WHERE completion_id = ?")
      .bind(completionId)
      .first<GameRow>();
  }

  /**
   * Records an archive attempt. Creates the game and its participants on the
   * first delivery; later deliveries only bump `attempts`. A completed game is
   * never moved back to `pending`.
   */
  async beginAttempt(msg: CompletionMessage, now: number): Promise<void> {
    const statements = [
      this.db
        .prepare(
          `INSERT INTO games (completion_id, room_code, status, attempts, player_count, round_count,
             started_at, finished_at, updated_at)
           VALUES (?1, ?2, 'pending', 1, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT (completion_id) DO UPDATE SET
             attempts = games.attempts + 1,
             status = CASE WHEN games.status = 'complete' THEN 'complete' ELSE 'pending' END,
             updated_at = excluded.updated_at`,
        )
        .bind(
          msg.completionId,
          msg.roomCode,
          msg.players.length,
          msg.roundCount,
          msg.startedAt,
          msg.finishedAt,
          now,
        ),
      ...msg.players.map((p) =>
        this.db
          .prepare(
            `INSERT INTO game_players (completion_id, player_id, name, player_order, token_hash)
             VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .bind(msg.completionId, p.id, p.name, p.order, p.tokenHash),
      ),
    ];
    await this.db.batch(statements);
  }

  /** Writes all entries and marks the game complete, atomically. */
  async complete(
    completionId: string,
    entries: SavedEntry[],
    archiveKey: string,
    now: number,
  ): Promise<void> {
    await this.db.batch([
      ...entries.map((e) =>
        this.db
          .prepare(
            `INSERT INTO game_entries (completion_id, chain_index, round_index, player_id, kind, text,
               image_key, timed_out)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .bind(
            completionId,
            e.chain,
            e.round,
            e.playerId,
            e.kind,
            e.text,
            e.imageKey,
            e.timedOut ? 1 : 0,
          ),
      ),
      this.db
        .prepare(
          `UPDATE games SET status = 'complete', last_error = NULL, archive_key = ?, archived_at = ?,
             updated_at = ? WHERE completion_id = ?`,
        )
        .bind(archiveKey, now, now, completionId),
    ]);
  }

  async markFailed(completionId: string, error: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE games SET status = 'failed', last_error = ?, updated_at = ?
         WHERE completion_id = ? AND status != 'complete'`,
      )
      .bind(error.slice(0, 500), now, completionId)
      .run();
  }

  async isParticipant(completionId: string, tokenHash: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS ok FROM game_players WHERE completion_id = ? AND token_hash = ?")
      .bind(completionId, tokenHash)
      .first();
    return row !== null;
  }

  async players(completionId: string): Promise<PlayerRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT player_id, name, player_order FROM game_players WHERE completion_id = ? ORDER BY player_order",
      )
      .bind(completionId)
      .all<PlayerRow>();
    return results;
  }

  async entries(completionId: string): Promise<EntryRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT chain_index, round_index, player_id, kind, text, image_key, timed_out
         FROM game_entries WHERE completion_id = ? ORDER BY chain_index, round_index`,
      )
      .bind(completionId)
      .all<EntryRow>();
    return results;
  }
}
