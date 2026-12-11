import { z } from "zod";
import { LIMITS, type RoundKind, type Segment, type TeamScore } from "@dt/protocol";

/** Queue message sent by a RoomDO when a game ends. Small: no drawings. */
export const completionMessageSchema = z.object({
  completionId: z.string().uuid(),
  doId: z.string().regex(/^[0-9a-f]{64}$/),
  roomCode: z.string(),
  startedAt: z.number().int(),
  finishedAt: z.number().int(),
  roundCount: z.number().int().min(1),
  teamCount: z.number().int().min(1).max(LIMITS.maxTeams).default(1),
  players: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        order: z.number().int(),
        team: z.number().int().min(0).default(0),
        tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .min(1),
});
export type CompletionMessage = z.infer<typeof completionMessageSchema>;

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

/** Full game data, fetched from the RoomDO by the consumer over RPC. */
export interface CompletionPayload {
  completionId: string;
  entries: CompletionEntry[];
  votes: { voterId: string; chain: number; success: boolean }[];
  /** Empty for single-team games. */
  scores: TeamScore[];
}
