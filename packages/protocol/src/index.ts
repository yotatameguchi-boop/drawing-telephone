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
  /** Every team needs at least this many players to start. */
  minPlayersPerTeam: 2,
  maxPlayersPerTeam: 8,
  maxTeams: 4,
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

/** Fixed team identities; a room uses the first `teamCount` of them. */
export const TEAMS = [
  { name: "ピンク", color: "#ff3d7f" },
  { name: "みずいろ", color: "#1ec8ff" },
  { name: "きいろ", color: "#ffd23f" },
  { name: "みどり", color: "#3ddc84" },
] as const;

export const maxPlayersFor = (teamCount: number) => teamCount * LIMITS.maxPlayersPerTeam;
export const minPlayersFor = (teamCount: number) => teamCount * LIMITS.minPlayersPerTeam;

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

export const roomStatusSchema = z.enum(["lobby", "playing", "voting", "finished"]);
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

export const teamCountSchema = z.number().int().min(1).max(LIMITS.maxTeams);

export const createRoomRequestSchema = z.object({
  name: playerNameSchema,
  teamCount: teamCountSchema.default(2),
});
export const joinRoomRequestSchema = z.object({ name: playerNameSchema });

export type CreateRoomRequest = z.input<typeof createRoomRequestSchema>;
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
  team: number;
  ownerId: string;
  ownerName: string;
  /** Judgments from other teams: how many said the message got through. */
  judgments: { yes: number; total: number };
  entries: GameResultEntry[];
}

export interface TeamScore {
  team: number;
  /** Percentage (0-100) of "got through" judgments the team's chains received. */
  score: number;
  /** 1 = winner. Teams with equal scores share a rank. */
  rank: number;
}

export interface GameResult {
  completionId: string;
  status: ArchiveStatus;
  roomCode: string;
  startedAt: number;
  finishedAt: number;
  teamCount: number;
  players: { id: string; name: string; team: number }[];
  /** Empty until `status` is `complete`, and for single-team games. */
  teams: TeamScore[];
  /** Empty until `status` is `complete`. */
  chains: GameResultChain[];
}

// ---------------------------------------------------------------------------
// WebSocket: client -> server
// ---------------------------------------------------------------------------

const roundSchema = z.number().int().min(0);
const chainSchema = z
  .number()
  .int()
  .min(0)
  .max(LIMITS.maxTeams * LIMITS.maxPlayersPerTeam);

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    /** Last sequence number the client has applied, or null for a fresh client. */
    lastSeq: z.number().int().min(0).nullable(),
    /** The event stream (team) `lastSeq` belongs to. */
    stream: z
      .number()
      .int()
      .min(0)
      .max(LIMITS.maxTeams - 1)
      .nullable(),
  }),
  z.object({ type: z.literal("start") }),
  z.object({ type: z.literal("set_teams"), teamCount: teamCountSchema }),
  /** Changes your own display name while still in the lobby. */
  z.object({ type: z.literal("rename"), name: playerNameSchema }),
  z.object({
    type: z.literal("stroke"),
    round: roundSchema,
    batchId: idSchema,
    segments: z.array(segmentSchema).min(1).max(LIMITS.maxSegmentsPerBatch),
  }),
  z.object({
    type: z.literal("clear"),
    round: roundSchema,
    batchId: idSchema,
  }),
  z.object({
    type: z.literal("submit"),
    round: roundSchema,
    text: z.string().trim().min(1).max(LIMITS.textMaxLength).optional(),
  }),
  /** Judge a chain of another team: did the first prompt survive to the end? */
  z.object({ type: z.literal("vote"), chain: chainSchema, success: z.boolean() }),
  z.object({
    type: z.literal("view_chains"),
    chains: z
      .array(chainSchema)
      .min(1)
      .max(LIMITS.maxTeams * LIMITS.maxPlayersPerTeam),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ---------------------------------------------------------------------------
// WebSocket: server -> client
// ---------------------------------------------------------------------------

export interface PublicPlayer {
  id: string;
  name: string;
  /** Join order across the room. Also the id of the chain this player starts. */
  order: number;
  team: number;
  connected: boolean;
}

/**
 * Events carry a server-assigned, strictly increasing `seq`. Each team has its
 * own stream: room-wide events appear in every stream, drawing events only in
 * the drawer's team stream.
 */
export type RoomEventBody =
  | { type: "player_joined"; player: PublicPlayer }
  | { type: "player_renamed"; playerId: string; name: string }
  | { type: "presence"; playerId: string; connected: boolean }
  | { type: "teams_changed"; teamCount: number }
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
  | { type: "voting_started"; deadline: number }
  /** The player has judged every chain of the other teams. */
  | { type: "voted"; playerId: string }
  | { type: "game_finished"; completionId: string }
  | { type: "archive"; completionId: string; status: ArchiveStatus };

export type RoomEvent = RoomEventBody & { seq: number; at: number };

/** Event types after which a client must reload a snapshot (per-player data changes). */
export const SNAPSHOT_BOUNDARY_EVENTS: ReadonlySet<RoomEventBody["type"]> = new Set([
  "teams_changed",
  "game_started",
  "round_started",
  "voting_started",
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

/** One chain at a glance: how the first prompt ended up. */
export interface ChainSummary {
  chain: number;
  team: number;
  ownerId: string;
  first: string | null;
  last: { kind: RoundKind; text: string | null };
}

export interface ChainEntry {
  round: number;
  playerId: string;
  kind: RoundKind;
  text: string | null;
  timedOut: boolean;
  segments: Segment[] | null;
}

export interface ChainDetail {
  chain: number;
  team: number;
  ownerId: string;
  entries: ChainEntry[];
}

export interface TeamStanding {
  team: number;
  size: number;
  /** Known once the game has finished (multi-team games only). */
  score: number | null;
  rank: number | null;
}

export interface RoomSnapshot {
  /** Last seq of the viewer's stream. */
  seq: number;
  /** The viewer's event stream (their team). */
  stream: number;
  serverTime: number;
  room: {
    code: string;
    status: RoomStatus;
    hostId: string;
    teamCount: number;
    round: number | null;
    roundCount: number | null;
    roundKind: RoundKind | null;
    /** Deadline of the current round or of the voting phase. */
    deadline: number | null;
    /** When the current round / voting started (for progress displays). */
    roundStartedAt: number | null;
    completionId: string | null;
    archiveStatus: ArchiveStatus | null;
  };
  /** `submitted` means "voted" during the voting phase. */
  players: (PublicPlayer & { submitted: boolean })[];
  teams: TeamStanding[];
  you: { playerId: string; team: number };
  task: Task | null;
  /** Live drawings of the viewer's team in the current draw round. */
  canvases: LiveCanvas[];
  /** Voting and finished phases: every chain of the room. */
  chains: ChainSummary[] | null;
  /** This player's judgments so far. */
  myVotes: { chain: number; success: boolean }[];
}

export type ServerMessage =
  | { type: "sync"; mode: "snapshot"; snapshot: RoomSnapshot }
  | { type: "sync"; mode: "delta"; fromSeq: number; events: RoomEvent[] }
  | { type: "event"; event: RoomEvent }
  | { type: "chains"; chains: ChainDetail[] }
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
  | "drawing_too_large"
  | "own_team";

// ---------------------------------------------------------------------------
// Game rules shared by client and server
// ---------------------------------------------------------------------------

/** All teams play the same number of rounds, sized for the largest team. */
export function roundCountFor(largestTeam: number): number {
  return Math.max(largestTeam, LIMITS.minRounds);
}

export function roundKind(round: number): RoundKind {
  if (round === 0) return "write";
  return round % 2 === 1 ? "draw" : "guess";
}

/** Position (within the team) of the chain a player works on in a given round. */
export function chainFor(playerOrder: number, round: number, players: number): number {
  return (((playerOrder - round) % players) + players) % players;
}

/** Score of a team: percentage of "got through" judgments, rounded. */
export function judgmentScore(yes: number, total: number): number {
  return total === 0 ? 0 : Math.round((yes / total) * 100);
}

/** Ranks scores so that ties share a rank (1, 1, 3). */
export function rankScores(scores: readonly number[]): number[] {
  return scores.map((s) => 1 + scores.filter((o) => o > s).length);
}
