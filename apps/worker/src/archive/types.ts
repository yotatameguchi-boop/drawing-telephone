import type { RoundKind, Segment, TeamScore } from "@dt/protocol";

/** Summary of a finished game, built by the RoomDO when it archives the game. */
export interface CompletionMessage {
  completionId: string;
  roomCode: string;
  startedAt: number;
  finishedAt: number;
  roundCount: number;
  teamCount: number;
  players: { id: string; name: string; order: number; team: number; tokenHash: string }[];
}

export interface CompletionEntry {
  round: number;
  /** Chain id = join order of the player who wrote its first prompt. */
  chain: number;
  /** Team the chain belongs to. */
  team: number;
  playerId: string;
  kind: RoundKind;
  text: string | null;
  timedOut: boolean;
  /** Set for draw rounds. */
  segments: Segment[] | null;
}

/** Full game data, read from the RoomDO's storage. */
export interface CompletionPayload {
  completionId: string;
  entries: CompletionEntry[];
  votes: { voterId: string; chain: number; success: boolean }[];
  /** Empty for single-team games. */
  scores: TeamScore[];
}
