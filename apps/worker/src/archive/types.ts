import { z } from "zod";
import type { RoundKind, Segment } from "@dt/protocol";

/** Queue message sent by a RoomDO when a game ends. Small: no drawings. */
export const completionMessageSchema = z.object({
  completionId: z.string().uuid(),
  doId: z.string().regex(/^[0-9a-f]{64}$/),
  roomCode: z.string(),
  startedAt: z.number().int(),
  finishedAt: z.number().int(),
  roundCount: z.number().int().min(1),
  players: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        order: z.number().int(),
        tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .min(1),
});
export type CompletionMessage = z.infer<typeof completionMessageSchema>;

export interface CompletionEntry {
  round: number;
  chain: number;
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
}
