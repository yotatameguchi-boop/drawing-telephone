import type { ArchiveStatus, RoundKind, TeamScore } from "@dt/protocol";
import type { CompletionMessage } from "../archive/types";

export interface GameRow {
  completion_id: string;
  room_code: string;
  status: ArchiveStatus;
  attempts: number;
  last_error: string | null;
  player_count: number;
  round_count: number;
  team_count: number;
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
  has_drawing: number;
  timed_out: number;
  team_index: number;
}

export interface PlayerRow {
  player_id: string;
  name: string;
  player_order: number;
  team_index: number;
}

export interface TeamRow {
  team_index: number;
  score: number;
  team_rank: number;
}

export interface VoteCountRow {
  chain_index: number;
  yes: number;
  total: number;
}

export interface SavedVote {
  voterId: string;
  chain: number;
  success: boolean;
}

export interface SavedEntry {
  chain: number;
  team: number;
  round: number;
  playerId: string;
  kind: RoundKind;
  text: string | null;
  /** Stroke data (JSON) of a drawing, rendered to SVG on request. */
  drawing: string | null;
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
             team_count, started_at, finished_at, updated_at)
           VALUES (?1, ?2, 'pending', 1, ?3, ?4, ?8, ?5, ?6, ?7)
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
          msg.teamCount,
        ),
      ...msg.players.map((p) =>
        this.db
          .prepare(
            `INSERT INTO game_players (completion_id, player_id, name, player_order, team_index,
               token_hash)
             VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .bind(msg.completionId, p.id, p.name, p.order, p.team, p.tokenHash),
      ),
    ];
    await this.db.batch(statements);
  }

  /** Writes entries, votes and scores and marks the game complete, atomically. */
  async complete(
    completionId: string,
    result: { entries: SavedEntry[]; votes: SavedVote[]; scores: TeamScore[] },
    now: number,
  ): Promise<void> {
    const { entries, votes, scores } = result;
    await this.db.batch([
      ...entries.map((e) =>
        this.db
          .prepare(
            `INSERT INTO game_entries (completion_id, chain_index, round_index, team_index, player_id,
               kind, text, drawing, timed_out)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .bind(
            completionId,
            e.chain,
            e.round,
            e.team,
            e.playerId,
            e.kind,
            e.text,
            e.drawing,
            e.timedOut ? 1 : 0,
          ),
      ),
      ...votes.map((v) =>
        this.db
          .prepare(
            `INSERT INTO game_votes (completion_id, voter_id, chain_index, success)
             VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          )
          .bind(completionId, v.voterId, v.chain, v.success ? 1 : 0),
      ),
      ...scores.map((t) =>
        this.db
          .prepare(
            `INSERT INTO game_teams (completion_id, team_index, score, team_rank) VALUES (?, ?, ?, ?)
             ON CONFLICT DO NOTHING`,
          )
          .bind(completionId, t.team, t.score, t.rank),
      ),
      this.db
        .prepare(
          `UPDATE games SET status = 'complete', last_error = NULL, archived_at = ?, updated_at = ?
           WHERE completion_id = ?`,
        )
        .bind(now, now, completionId),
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
        "SELECT player_id, name, player_order, team_index FROM game_players WHERE completion_id = ? ORDER BY player_order",
      )
      .bind(completionId)
      .all<PlayerRow>();
    return results;
  }

  async entries(completionId: string): Promise<EntryRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT chain_index, round_index, team_index, player_id, kind, text,
           drawing IS NOT NULL AS has_drawing, timed_out
         FROM game_entries WHERE completion_id = ? ORDER BY chain_index, round_index`,
      )
      .bind(completionId)
      .all<EntryRow>();
    return results;
  }

  async teams(completionId: string): Promise<TeamRow[]> {
    const { results } = await this.db
      .prepare(
        "SELECT team_index, score, team_rank FROM game_teams WHERE completion_id = ? ORDER BY team_index",
      )
      .bind(completionId)
      .all<TeamRow>();
    return results;
  }

  async voteCounts(completionId: string): Promise<VoteCountRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT chain_index, SUM(success) AS yes, COUNT(*) AS total FROM game_votes
         WHERE completion_id = ?
         GROUP BY chain_index`,
      )
      .bind(completionId)
      .all<VoteCountRow>();
    return results;
  }

  /** Stroke data of one drawing, or null. */
  async drawing(completionId: string, chain: number, round: number): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT drawing FROM game_entries
         WHERE completion_id = ? AND chain_index = ? AND round_index = ?`,
      )
      .bind(completionId, chain, round)
      .first<{ drawing: string | null }>();
    return row?.drawing ?? null;
  }
}
