/**
 * Shared wire protocol for the drawing-telephone game.
 *
 * Every value that crosses the network (HTTP bodies and WebSocket frames) is
 * described here as a Zod schema so that the server can validate it at runtime
 * and the client can share the same TypeScript types.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Limits (enforced by the server, mirrored by the client for good UX)
// ---------------------------------------------------------------------------

export const LIMITS = {
  minPlayers: 2,
  maxPlayers: 8,
  minRounds: 3,
  nameMaxLength: 20,
  textMaxLength: 80,
  canvasWidth: 800,
  canvasHeight: 600,
  minStrokeWidth: 1,
  maxStrokeWidth: 40,
  maxSegmentsPerBatch: 32,
  /** Points (x,y pairs) per segment. */
  maxPointsPerSegment: 256,
  /** Points (x,y pairs) per drawing, summed over all segments. */
  maxPointsPerDrawing: 12_000,
  /** Raw WebSocket frame size accepted by the server. */
  maxMessageBytes: 32 * 1024,
  /** Token bucket: burst size and refill per second, per connection. */
  rateBurst: 40,
  ratePerSecond: 20,
  /** Max events returned as a delta on reconnect before falling back to a snapshot. */
  maxDeltaEvents: 500,
} as const;

export const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 6;

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

export const roomCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-HJ-NP-Z2-9]{6}$/, "invalid room code");

export const playerNameSchema = z.string().trim().min(1).max(LIMITS.nameMaxLength);

export const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const roundKindSchema = z.enum(["write", "draw", "guess"]);
export type RoundKind = z.infer<typeof roundKindSchema>;

export const roomStatusSchema = z.enum(["lobby", "playing", "finished"]);
export type RoomStatus = z.infer<typeof roomStatusSchema>;

export const archiveStatusSchema = z.enum(["pending", "complete", "failed"]);
export type ArchiveStatus = z.infer<typeof archiveStatusSchema>;

/**
 * A piece of a stroke. `points` is a flat list `[x0, y0, x1, y1, ...]` in the
 * logical canvas coordinate space (integers). A long stroke is sent as several
 * segments that share a `strokeId`; each segment repeats the last point of the
 * previous one so that segments join without gaps.
 */
export const segmentSchema = z
  .object({
    strokeId: idSchema,
    color: colorSchema,
    width: z.number().int().min(LIMITS.minStrokeWidth).max(LIMITS.maxStrokeWidth),
    points: z
      .array(z.number().int())
      .min(2)
      .max(LIMITS.maxPointsPerSegment * 2),
  })
  .superRefine((seg, ctx) => {
    if (seg.points.length % 2 !== 0) {
      ctx.addIssue({ code: "custom", message: "points must be x,y pairs" });
      return;
    }
    for (let i = 0; i < seg.points.length; i += 2) {
      const x = seg.points[i]!;
      const y = seg.points[i + 1]!;
      if (x < 0 || x > LIMITS.canvasWidth || y < 0 || y > LIMITS.canvasHeight) {
        ctx.addIssue({ code: "custom", message: "point out of canvas" });
        return;
      }
    }
  });
export type Segment = z.infer<typeof segmentSchema>;

export function segmentPointCount(segments: readonly Segment[]): number {
  let n = 0;
  for (const s of segments) n += s.points.length / 2;
  return n;
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

export const createRoomRequestSchema = z.object({ name: playerNameSchema });
export const joinRoomRequestSchema = z.object({ name: playerNameSchema });

export type CreateRoomRequest = z.infer<typeof createRoomRequestSchema>;
export type JoinRoomRequest = z.infer<typeof joinRoomRequestSchema>;

export interface PlayerCredentials {
  code: string;
  playerId: string;
  /** Bearer token. Kept by the client only; the server stores a SHA-256 hash. */
  token: string;
}

export interface TicketResponse {
  ticket: string;
  expiresAt: number;
}

export interface ApiError {
  error: { code: string; message: string };
}

export interface GameResultEntry {
  round: number;
  playerId: string;
  playerName: string;
  kind: RoundKind;
  text: string | null;
  imageUrl: string | null;
  timedOut: boolean;
}

export interface GameResultChain {
  chain: number;
  ownerId: string;
  ownerName: string;
  entries: GameResultEntry[];
}

export interface GameResult {
  completionId: string;
  status: ArchiveStatus;
  roomCode: string;
  startedAt: number;
  finishedAt: number;
  players: { id: string; name: string }[];
  /** Empty until `status` is `complete`. */
  chains: GameResultChain[];
}

// ---------------------------------------------------------------------------
// WebSocket: client -> server
// ---------------------------------------------------------------------------

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    /** Last sequence number the client has applied, or null for a fresh client. */
    lastSeq: z.number().int().min(0).nullable(),
  }),
  z.object({ type: z.literal("start") }),
  z.object({
    type: z.literal("stroke"),
    round: z.number().int().min(0),
    batchId: idSchema,
    segments: z.array(segmentSchema).min(1).max(LIMITS.maxSegmentsPerBatch),
  }),
  z.object({
    type: z.literal("clear"),
    round: z.number().int().min(0),
    batchId: idSchema,
  }),
  z.object({
    type: z.literal("submit"),
    round: z.number().int().min(0),
    text: z.string().trim().min(1).max(LIMITS.textMaxLength).optional(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ---------------------------------------------------------------------------
// WebSocket: server -> client
// ---------------------------------------------------------------------------

export interface PublicPlayer {
  id: string;
  name: string;
  order: number;
  connected: boolean;
}

/** Events carry a server-assigned, strictly increasing `seq` per room. */
export type RoomEventBody =
  | { type: "player_joined"; player: PublicPlayer }
  | { type: "presence"; playerId: string; connected: boolean }
  | { type: "game_started"; completionId: string; roundCount: number }
  | { type: "round_started"; round: number; kind: RoundKind; deadline: number }
  | { type: "submitted"; round: number; playerId: string }
  | {
      type: "stroke";
      round: number;
      chain: number;
      playerId: string;
      batchId: string;
      segments: Segment[];
    }
  | { type: "cleared"; round: number; chain: number; playerId: string; batchId: string }
  | { type: "game_finished"; completionId: string }
  | { type: "archive"; completionId: string; status: ArchiveStatus };

export type RoomEvent = RoomEventBody & { seq: number; at: number };

/** Event types after which a client must reload a snapshot (per-player data changes). */
export const SNAPSHOT_BOUNDARY_EVENTS: ReadonlySet<RoomEventBody["type"]> = new Set([
  "game_started",
  "round_started",
  "game_finished",
]);

export type TaskPrompt =
  { kind: "text"; text: string | null } | { kind: "drawing"; segments: Segment[] };

export interface Task {
  round: number;
  chain: number;
  kind: RoundKind;
  /** What this player reacts to. `null` in the first (write) round. */
  prompt: TaskPrompt | null;
  submitted: boolean;
  /** The player's own submitted text, if any. */
  text: string | null;
}

export interface LiveCanvas {
  chain: number;
  playerId: string;
  segments: Segment[];
}

export interface RoomSnapshot {
  seq: number;
  serverTime: number;
  room: {
    code: string;
    status: RoomStatus;
    hostId: string;
    round: number | null;
    roundCount: number | null;
    roundKind: RoundKind | null;
    deadline: number | null;
    /** When the current round started (for progress displays). */
    roundStartedAt: number | null;
    completionId: string | null;
    archiveStatus: ArchiveStatus | null;
  };
  players: (PublicPlayer & { submitted: boolean })[];
  you: { playerId: string };
  task: Task | null;
  /** Live drawings of the current draw round (everyone's canvas). */
  canvases: LiveCanvas[];
}

export type ServerMessage =
  | { type: "sync"; mode: "snapshot"; snapshot: RoomSnapshot }
  | { type: "sync"; mode: "delta"; fromSeq: number; events: RoomEvent[] }
  | { type: "event"; event: RoomEvent }
  | { type: "error"; code: ErrorCode; message: string; ref?: string };

export type ErrorCode =
  | "bad_request"
  | "too_large"
  | "rate_limited"
  | "forbidden"
  | "not_your_turn"
  | "wrong_round"
  | "already_submitted"
  | "invalid_state"
  | "drawing_too_large";

// ---------------------------------------------------------------------------
// Game rules shared by client and server
// ---------------------------------------------------------------------------

export function roundCountFor(players: number): number {
  return Math.max(players, LIMITS.minRounds);
}

export function roundKind(round: number): RoundKind {
  if (round === 0) return "write";
  return round % 2 === 1 ? "draw" : "guess";
}

/** Chain (book) a player works on in a given round. */
export function chainFor(playerOrder: number, round: number, players: number): number {
  return (((playerOrder - round) % players) + players) % players;
}
