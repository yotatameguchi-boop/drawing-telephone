import { DurableObject } from "cloudflare:workers";
import {
  LIMITS,
  SNAPSHOT_BOUNDARY_EVENTS,
  chainFor,
  clientMessageSchema,
  maxPlayersFor,
  judgmentScore,
  rankScores,
  roundCountFor,
  roundKind,
  segmentPointCount,
  type ArchiveStatus,
  type ChainDetail,
  type ChainSummary,
  type ClientMessage,
  type ErrorCode,
  type LiveCanvas,
  type RoomEvent,
  type RoomEventBody,
  type RoomSnapshot,
  type RoomStatus,
  type Segment,
  type ServerMessage,
  type Task,
  type TeamScore,
} from "@dt/protocol";
import type { CompletionEntry, CompletionMessage, CompletionPayload } from "../archive/types";
import { archiveCompletion, retryDelaySeconds } from "../archive/archiver";
import { readConfig, sessionSecret, type AppConfig } from "../config";
import { GamesRepository } from "../db/games-repo";
import { randomId, sha256Hex, signToken, verifyToken } from "../crypto";
import { errorMessage, log } from "../log";
import { migrate } from "./schema";

const TICKET_TTL_MS = 60_000;
const EVENT_RETENTION = 2_000;
/** Grace period for network latency after a deadline. */
const DEADLINE_GRACE_MS = 1_500;
const STREAMS = Array.from({ length: LIMITS.maxTeams }, (_, i) => i);

interface RoomState {
  code: string;
  status: RoomStatus;
  hostId: string;
  teamCount: number;
  createdAt: number;
  expiresAt: number;
  /** Last seq per stream (one stream per team slot). */
  seqs: number[];
  round: number | null;
  roundCount: number | null;
  deadline: number | null;
  phaseStartedAt: number | null;
  completionId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  scores: TeamScore[] | null;
  /** When to retry archiving the finished game, if an attempt failed. */
  archiveRetryAt: number | null;
}

interface PlayerRow {
  id: string;
  name: string;
  token_hash: string;
  order_index: number;
  team: number;
  [key: string]: SqlStorageValue;
}

interface EntryRow {
  round: number;
  chain: number;
  player_id: string;
  text: string | null;
  timed_out: number;
  [key: string]: SqlStorageValue;
}

interface Attachment {
  playerId: string;
}

interface TicketPayload {
  v: 1;
  d: string;
  p: string;
  e: number;
  n: string;
}

export type RpcResult<T> = ({ ok: true } & T) | { ok: false; code: string; message: string };

export type JoinResult = RpcResult<{ playerId: string; token: string }>;

class ClientError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Bucket {
  tokens: number;
  last: number;
}

const PLAYER_COLUMNS = "id, name, token_hash, order_index, team";

export class RoomDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly config: AppConfig;
  private state: RoomState | null = null;
  private deleted = false;
  /** Best-effort per-connection rate limiter (reset when the object hibernates). */
  private readonly buckets = new WeakMap<WebSocket, Bucket>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.config = readConfig(env);
    ctx.blockConcurrencyWhile(async () => {
      migrate(this.sql);
      this.state = this.loadState();
    });
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // -------------------------------------------------------------------------
  // RPC: called by the API Worker
  // -------------------------------------------------------------------------

  async initialize(code: string, hostName: string, teamCount = 1): Promise<JoinResult> {
    if (this.deleted || this.state) {
      return { ok: false, code: "conflict", message: "room already initialized" };
    }
    const now = Date.now();
    const { playerId, token, tokenHash } = await newCredentials();
    this.state = {
      code,
      status: "lobby",
      hostId: playerId,
      teamCount,
      createdAt: now,
      expiresAt: now + this.config.roomTtlMs,
      seqs: STREAMS.map(() => 0),
      round: null,
      roundCount: null,
      deadline: null,
      phaseStartedAt: null,
      completionId: null,
      startedAt: null,
      finishedAt: null,
      scores: null,
      archiveRetryAt: null,
    };
    this.ctx.storage.transactionSync(() => {
      this.insertPlayer(playerId, hostName, tokenHash, 0, 0, now);
      this.saveState();
    });
    await this.scheduleAlarm();
    log("info", "room.created", { code, playerId, teamCount });
    return { ok: true, playerId, token };
  }

  /** Joins the room and lands in the team with the fewest players. */
  async join(name: string): Promise<JoinResult> {
    const state = this.state;
    if (!state || this.deleted) return notFound();
    if (state.status !== "lobby") {
      return { ok: false, code: "game_started", message: "the game has already started" };
    }
    const players = this.players();
    if (players.length >= maxPlayersFor(state.teamCount)) {
      return { ok: false, code: "room_full", message: "the room is full" };
    }
    const team = smallestTeam(players, state.teamCount);
    const order = players.length;
    const now = Date.now();
    const { playerId, token, tokenHash } = await newCredentials();
    this.ctx.storage.transactionSync(() => {
      this.insertPlayer(playerId, name, tokenHash, order, team, now);
    });
    this.appendEvent({
      type: "player_joined",
      player: { id: playerId, name, order, team, connected: false },
    });
    log("info", "room.joined", { code: state.code, playerId, team, players: order + 1 });
    return { ok: true, playerId, token };
  }

  /** Exchanges a long-lived player token for a short-lived, single-use WebSocket ticket. */
  async issueTicket(token: string): Promise<RpcResult<{ ticket: string; expiresAt: number }>> {
    if (!this.state || this.deleted) return notFound();
    const player = await this.playerByToken(token);
    if (!player) return { ok: false, code: "unauthorized", message: "invalid token" };
    const expiresAt = Date.now() + TICKET_TTL_MS;
    const payload: TicketPayload = {
      v: 1,
      d: this.ctx.id.toString(),
      p: player.id,
      e: expiresAt,
      n: randomId(12),
    };
    const ticket = await signToken(sessionSecret(this.env), payload);
    return { ok: true, ticket, expiresAt };
  }

  private completionPayload(completionId: string): CompletionPayload {
    const state = this.requireState();
    if (state.completionId !== completionId || state.status !== "finished") {
      throw new Error(`completion ${completionId} not available in this room`);
    }
    const teamOfChain = this.teamOfChain();
    const entries: CompletionEntry[] = this.entries().map((e) => ({
      round: e.round,
      chain: e.chain,
      team: teamOfChain.get(e.chain) ?? 0,
      playerId: e.player_id,
      kind: roundKind(e.round),
      text: e.text,
      timedOut: e.timed_out === 1,
      segments: roundKind(e.round) === "draw" ? this.segmentsFor(e.round, e.chain) : null,
    }));
    const votes = this.sql
      .exec<{ voter_id: string; chain: number; success: number }>(
        "SELECT voter_id, chain, success FROM votes ORDER BY voter_id, chain",
      )
      .toArray()
      .map((v) => ({ voterId: v.voter_id, chain: v.chain, success: v.success === 1 }));
    return { completionId, entries, votes, scores: state.scores ?? [] };
  }

  /** Records the archive outcome and tells every connected player. */
  private markArchive(completionId: string, status: ArchiveStatus, error?: string): void {
    const state = this.state;
    if (!state || this.deleted || state.completionId !== completionId) return;
    this.sql.exec(
      "UPDATE completion SET status = ?, last_error = ?, updated_at = ? WHERE completion_id = ?",
      status,
      error ?? null,
      Date.now(),
      completionId,
    );
    this.appendEvent({ type: "archive", completionId, status });
  }

  // -------------------------------------------------------------------------
  // WebSocket (Hibernation API)
  // -------------------------------------------------------------------------

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const state = this.state;
    if (!state || this.deleted) return new Response("room not found", { status: 404 });

    const ticket = new URL(request.url).searchParams.get("ticket") ?? "";
    const playerId = await this.consumeTicket(ticket);
    if (!playerId) return new Response("invalid ticket", { status: 401 });

    // One live socket per player: a new tab or a reconnect replaces the old one.
    for (const old of this.ctx.getWebSockets(playerId)) {
      try {
        old.close(4000, "replaced by a newer connection");
      } catch {
        // already closed
      }
    }

    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [playerId]);
    server.serializeAttachment({ playerId } satisfies Attachment);
    this.appendEvent({ type: "presence", playerId, connected: true });
    log("info", "ws.connected", { code: state.code, playerId });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const { playerId } = ws.deserializeAttachment() as Attachment;
    if (typeof raw !== "string") {
      return this.sendError(ws, "bad_request", "binary frames are not supported");
    }
    if (new TextEncoder().encode(raw).byteLength > LIMITS.maxMessageBytes) {
      return this.sendError(ws, "too_large", `message exceeds ${LIMITS.maxMessageBytes} bytes`);
    }
    if (!this.takeToken(ws)) {
      return this.sendError(ws, "rate_limited", "too many messages");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return this.sendError(ws, "bad_request", "invalid JSON");
    }
    const result = clientMessageSchema.safeParse(parsed);
    if (!result.success) {
      const ref = (parsed as { batchId?: unknown })?.batchId;
      return this.sendError(
        ws,
        "bad_request",
        result.error.issues[0]?.message ?? "invalid message",
        typeof ref === "string" ? ref : undefined,
      );
    }
    const msg = result.data;
    try {
      await this.handle(ws, playerId, msg);
    } catch (err) {
      if (err instanceof ClientError) {
        const ref = "batchId" in msg ? msg.batchId : undefined;
        return this.sendError(ws, err.code, err.message, ref);
      }
      log("error", "ws.handler_failed", { playerId, type: msg.type, error: errorMessage(err) });
      return this.sendError(ws, "invalid_state", "internal error");
    }
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.onDisconnect(ws, code);
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    log("warn", "ws.error", { error: errorMessage(error) });
    this.onDisconnect(ws, 1011);
  }

  private onDisconnect(ws: WebSocket, code: number): void {
    if (!this.state || this.deleted) return;
    const { playerId } = ws.deserializeAttachment() as Attachment;
    const stillOnline = this.ctx
      .getWebSockets(playerId)
      .some((other) => other !== ws && other.readyState === WebSocket.OPEN);
    if (!stillOnline) this.appendEvent({ type: "presence", playerId, connected: false });
    log("info", "ws.closed", { code: this.state.code, playerId, closeCode: code });
  }

  // -------------------------------------------------------------------------
  // Game logic (server authoritative)
  // -------------------------------------------------------------------------

  private async handle(ws: WebSocket, playerId: string, msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case "hello":
        return this.sync(ws, playerId, msg.lastSeq, msg.stream);
      case "start":
        return this.startGame(playerId);
      case "set_teams":
        return this.setTeams(playerId, msg.teamCount);
      case "rename":
        return this.rename(playerId, msg.name);
      case "stroke":
        return this.addStroke(playerId, msg.round, msg.batchId, msg.segments);
      case "clear":
        return this.clearCanvas(playerId, msg.round, msg.batchId);
      case "submit":
        return this.submit(playerId, msg.round, msg.text);
      case "vote":
        return this.vote(playerId, msg.chain, msg.success);
      case "view_chains":
        return this.viewChains(ws, msg.chains);
    }
  }

  /** A player changes their own display name; only allowed before the game starts. */
  private rename(playerId: string, name: string): void {
    const state = this.requireState();
    if (state.status !== "lobby") throw new ClientError("invalid_state", "already started");
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE players SET name = ? WHERE id = ?", name, playerId);
    });
    this.appendEvent({ type: "player_renamed", playerId, name });
  }

  /** Host changes the number of teams; everyone is re-dealt in join order. */
  private setTeams(playerId: string, teamCount: number): void {
    const state = this.requireState();
    if (state.hostId !== playerId) throw new ClientError("forbidden", "only the host can do this");
    if (state.status !== "lobby") throw new ClientError("invalid_state", "already started");
    const players = this.players();
    if (players.length > maxPlayersFor(teamCount)) {
      throw new ClientError("invalid_state", "too many players for that many teams");
    }
    if (teamCount === state.teamCount) return;
    state.teamCount = teamCount;
    this.ctx.storage.transactionSync(() => {
      players.forEach((p, i) =>
        this.sql.exec("UPDATE players SET team = ? WHERE id = ?", i % teamCount, p.id),
      );
      this.saveState();
    });
    this.appendEvent({ type: "teams_changed", teamCount });
    this.broadcastSnapshots();
    log("info", "room.teams_changed", { code: state.code, teamCount });
  }

  private async startGame(playerId: string): Promise<void> {
    const state = this.requireState();
    if (state.hostId !== playerId) throw new ClientError("forbidden", "only the host can start");
    if (state.status !== "lobby") throw new ClientError("invalid_state", "already started");
    const sizes = this.teamSizes();
    if (sizes.some((n) => n < LIMITS.minPlayersPerTeam)) {
      throw new ClientError(
        "invalid_state",
        `every team needs at least ${LIMITS.minPlayersPerTeam} players`,
      );
    }
    state.status = "playing";
    state.roundCount = roundCountFor(Math.max(...sizes));
    state.completionId = crypto.randomUUID();
    state.startedAt = Date.now();
    this.saveState();
    this.appendEvent({
      type: "game_started",
      completionId: state.completionId,
      roundCount: state.roundCount,
    });
    log("info", "game.started", {
      code: state.code,
      teams: sizes,
      completionId: state.completionId,
    });
    await this.startRound(0);
  }

  private async startRound(round: number): Promise<void> {
    const state = this.requireState();
    const kind = roundKind(round);
    const seconds = kind === "draw" ? this.config.drawSeconds : this.config.writeSeconds;
    const now = Date.now();
    state.round = round;
    state.phaseStartedAt = now;
    state.deadline = now + seconds * 1000;
    this.saveState();
    this.appendEvent({ type: "round_started", round, kind, deadline: state.deadline });
    this.broadcastSnapshots();
    await this.scheduleAlarm();
  }

  /** The chain a player works on in a round, after validating the turn. */
  private currentTurn(playerId: string, round: number): { chain: number; kind: string } {
    const state = this.requireState();
    if (state.status !== "playing" || state.round === null) {
      throw new ClientError("invalid_state", "the game is not running");
    }
    if (round !== state.round) throw new ClientError("wrong_round", "that round is over");
    const player = this.playerById(playerId);
    if (!player) throw new ClientError("forbidden", "not a player of this room");
    const chain = this.chainOf(player, round, this.players());
    if (this.entryExists(round, chain)) {
      throw new ClientError("already_submitted", "you already submitted this round");
    }
    return { chain, kind: roundKind(round) };
  }

  /**
   * Chain id a player works on: chains rotate inside the team only. A chain is
   * identified by the join order of the teammate who wrote its first prompt.
   */
  private chainOf(player: PlayerRow, round: number, players: PlayerRow[]): number {
    const team = players.filter((p) => p.team === player.team);
    const position = team.findIndex((p) => p.id === player.id);
    return team[chainFor(position, round, team.length)]!.order_index;
  }

  private addStroke(playerId: string, round: number, batchId: string, segments: Segment[]): void {
    const { chain, kind } = this.currentTurn(playerId, round);
    if (kind !== "draw") throw new ClientError("not_your_turn", "this is not a drawing round");
    const used =
      this.sql
        .exec<{ n: number | null }>(
          "SELECT SUM(point_count) AS n FROM strokes WHERE round = ? AND chain = ?",
          round,
          chain,
        )
        .one().n ?? 0;
    const points = segmentPointCount(segments);
    if (used + points > LIMITS.maxPointsPerDrawing) {
      throw new ClientError("drawing_too_large", "the drawing has too many points");
    }
    // Drawings are only streamed to the drawer's own team.
    this.appendEvent(
      { type: "stroke", round, chain, playerId, batchId, segments },
      {
        streams: [this.playerById(playerId)!.team],
        write: (seq) => {
          this.sql.exec(
            "INSERT INTO strokes (seq, round, chain, player_id, batch_id, segments, point_count) VALUES (?, ?, ?, ?, ?, ?, ?)",
            seq,
            round,
            chain,
            playerId,
            batchId,
            JSON.stringify(segments),
            points,
          );
        },
      },
    );
  }

  private clearCanvas(playerId: string, round: number, batchId: string): void {
    const { chain, kind } = this.currentTurn(playerId, round);
    if (kind !== "draw") throw new ClientError("not_your_turn", "this is not a drawing round");
    this.appendEvent(
      { type: "cleared", round, chain, playerId, batchId },
      {
        streams: [this.playerById(playerId)!.team],
        write: () => {
          this.sql.exec("DELETE FROM strokes WHERE round = ? AND chain = ?", round, chain);
        },
      },
    );
  }

  private async submit(playerId: string, round: number, text: string | undefined): Promise<void> {
    const state = this.requireState();
    if (state.deadline !== null && Date.now() > state.deadline + DEADLINE_GRACE_MS) {
      throw new ClientError("wrong_round", "the round deadline has passed");
    }
    const { chain, kind } = this.currentTurn(playerId, round);
    if (kind !== "draw" && !text) {
      throw new ClientError("bad_request", "text is required in this round");
    }
    this.appendEvent(
      { type: "submitted", round, playerId },
      {
        write: () => {
          this.sql.exec(
            "INSERT INTO entries (round, chain, player_id, kind, text, timed_out, submitted_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
            round,
            chain,
            playerId,
            kind,
            kind === "draw" ? null : text!,
            Date.now(),
          );
        },
      },
    );
    const submitted = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE round = ?", round)
      .one().n;
    if (submitted >= this.playerCount()) await this.endRound();
  }

  /** Closes the current round, filling in players who ran out of time. */
  private async endRound(): Promise<void> {
    const state = this.requireState();
    if (state.status !== "playing" || state.round === null) return;
    const round = state.round;
    const now = Date.now();
    const players = this.players();
    this.ctx.storage.transactionSync(() => {
      for (const p of players) {
        // Drawings keep whatever was drawn before the deadline.
        this.sql.exec(
          "INSERT OR IGNORE INTO entries (round, chain, player_id, kind, text, timed_out, submitted_at) VALUES (?, ?, ?, ?, NULL, 1, ?)",
          round,
          this.chainOf(p, round, players),
          p.id,
          roundKind(round),
          now,
        );
      }
    });
    if (round + 1 < (state.roundCount ?? 0)) {
      await this.startRound(round + 1);
    } else if (state.teamCount > 1) {
      await this.startVoting();
    } else {
      await this.finishGame();
    }
  }

  // -------------------------------------------------------------------------
  // Voting (team battle)
  // -------------------------------------------------------------------------

  private async startVoting(): Promise<void> {
    const state = this.requireState();
    const now = Date.now();
    state.status = "voting";
    state.round = null;
    state.phaseStartedAt = now;
    state.deadline = now + this.config.voteSeconds * 1000;
    this.saveState();
    this.appendEvent({ type: "voting_started", deadline: state.deadline });
    this.broadcastSnapshots();
    await this.scheduleAlarm();
    log("info", "game.voting_started", { code: state.code });
  }

  /**
   * Judges one chain of another team: did the first prompt survive to the end?
   * A judgment can be changed until voting ends.
   */
  private async vote(playerId: string, chain: number, success: boolean): Promise<void> {
    const state = this.requireState();
    if (state.status !== "voting") throw new ClientError("invalid_state", "voting is not open");
    if (state.deadline !== null && Date.now() > state.deadline + DEADLINE_GRACE_MS) {
      throw new ClientError("invalid_state", "voting is closed");
    }
    const voter = this.playerById(playerId);
    if (!voter) throw new ClientError("forbidden", "not a player of this room");
    const teamOfChain = this.teamOfChain();
    const team = teamOfChain.get(chain);
    if (team === undefined) throw new ClientError("bad_request", "no such chain");
    if (team === voter.team) throw new ClientError("own_team", "you cannot judge your own team");

    const wasDone = this.hasVotedAll(voter, teamOfChain);
    this.sql.exec(
      `INSERT INTO votes (voter_id, chain, success, voted_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (voter_id, chain) DO UPDATE SET success = excluded.success,
         voted_at = excluded.voted_at`,
      playerId,
      chain,
      success ? 1 : 0,
      Date.now(),
    );
    // The voter's own snapshot reflects the judgment immediately.
    for (const ws of this.ctx.getWebSockets(playerId)) {
      this.send(ws, { type: "sync", mode: "snapshot", snapshot: this.buildSnapshot(playerId) });
    }
    if (wasDone || !this.hasVotedAll(voter, teamOfChain)) return;
    this.appendEvent({ type: "voted", playerId });
    if (this.votersDone().length >= this.playerCount()) await this.finishGame();
  }

  private hasVotedAll(voter: PlayerRow, teamOfChain: Map<number, number>): boolean {
    const needed = [...teamOfChain.values()].filter((t) => t !== voter.team).length;
    const done = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM votes WHERE voter_id = ?", voter.id)
      .one().n;
    return done >= needed;
  }

  /** Players who have judged every chain of the other teams. */
  private votersDone(): string[] {
    const players = this.players();
    const teamOfChain = this.teamOfChain();
    return players.filter((p) => this.hasVotedAll(p, teamOfChain)).map((p) => p.id);
  }

  /** Full chains, for the voting and results screens. Never during play. */
  private viewChains(ws: WebSocket, chains: number[]): void {
    const state = this.requireState();
    if (state.status !== "voting" && state.status !== "finished") {
      throw new ClientError("invalid_state", "chains are revealed after the last round");
    }
    const teamOfChain = this.teamOfChain();
    const owners = new Map(this.players().map((p) => [p.order_index, p.id]));
    const entries = this.entries();
    for (const chain of new Set(chains)) {
      const team = teamOfChain.get(chain);
      if (team === undefined) continue;
      const detail: ChainDetail = {
        chain,
        team,
        ownerId: owners.get(chain)!,
        entries: entries
          .filter((e) => e.chain === chain)
          .map((e) => ({
            round: e.round,
            playerId: e.player_id,
            kind: roundKind(e.round),
            text: e.text,
            timedOut: e.timed_out === 1,
            segments: roundKind(e.round) === "draw" ? this.segmentsFor(e.round, chain) : null,
          })),
      };
      this.send(ws, { type: "chains", chains: [detail] });
    }
  }

  /** Team score = percentage of "got through" judgments its chains received. */
  private computeScores(): TeamScore[] {
    const state = this.requireState();
    const teamOfChain = this.teamOfChain();
    const yes = Array.from({ length: state.teamCount }, () => 0);
    const total = Array.from({ length: state.teamCount }, () => 0);
    const rows = this.sql.exec<{ chain: number; success: number }>(
      "SELECT chain, success FROM votes",
    );
    for (const v of rows) {
      const team = teamOfChain.get(v.chain);
      if (team === undefined) continue;
      total[team]! += 1;
      yes[team]! += v.success;
    }
    const scores = yes.map((y, team) => judgmentScore(y, total[team]!));
    const ranks = rankScores(scores);
    return scores.map((score, team) => ({ team, score, rank: ranks[team]! }));
  }

  private async finishGame(): Promise<void> {
    const state = this.requireState();
    const now = Date.now();
    state.status = "finished";
    state.scores = state.teamCount > 1 ? this.computeScores() : null;
    state.round = null;
    state.deadline = null;
    state.phaseStartedAt = null;
    state.finishedAt = now;
    state.expiresAt = Math.max(state.expiresAt, now + this.config.roomTtlMs);
    const completionId = state.completionId!;
    this.ctx.storage.transactionSync(() => {
      this.saveState();
      this.sql.exec(
        "INSERT OR IGNORE INTO completion (completion_id, status, updated_at) VALUES (?, 'pending', ?)",
        completionId,
        now,
      );
    });
    this.appendEvent({ type: "game_finished", completionId });
    this.broadcastSnapshots();
    log("info", "game.finished", { code: state.code, completionId, scores: state.scores });
    await this.archiveGame();
  }

  /**
   * Writes the finished game to D1 (idempotent per completionId). On failure
   * the alarm retries with backoff; the room is not deleted until it succeeds.
   */
  private async archiveGame(): Promise<void> {
    const state = this.requireState();
    const completionId = state.completionId;
    if (!completionId || state.startedAt === null || state.finishedAt === null) return;
    state.archiveRetryAt = null;
    const message: CompletionMessage = {
      completionId,
      roomCode: state.code,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      roundCount: state.roundCount ?? 0,
      teamCount: state.teamCount,
      players: this.players().map((p) => ({
        id: p.id,
        name: p.name,
        order: p.order_index,
        team: p.team,
        tokenHash: p.token_hash,
      })),
    };
    this.sql.exec(
      "UPDATE completion SET enqueue_attempts = enqueue_attempts + 1, updated_at = ? WHERE completion_id = ?",
      Date.now(),
      completionId,
    );
    try {
      const outcome = await archiveCompletion(message, {
        games: new GamesRepository(this.env.DB),
        loadPayload: async () => this.completionPayload(completionId),
        notify: async (_msg, status, error) => this.markArchive(completionId, status, error),
        now: () => Date.now(),
      });
      log("info", `archive.${outcome}`, { code: state.code, completionId });
    } catch (err) {
      const attempts = this.sql
        .exec<{ n: number }>(
          "SELECT enqueue_attempts AS n FROM completion WHERE completion_id = ?",
          completionId,
        )
        .one().n;
      const delay = retryDelaySeconds(attempts);
      state.archiveRetryAt = Date.now() + delay * 1000;
      log("error", "archive.failed", {
        code: state.code,
        completionId,
        attempts,
        retryInSeconds: delay,
        error: errorMessage(err),
      });
    }
    this.saveState();
    await this.scheduleAlarm();
  }

  // -------------------------------------------------------------------------
  // Alarm: deadlines, archive retries and cleanup share one alarm.
  // -------------------------------------------------------------------------

  override async alarm(): Promise<void> {
    const state = this.state;
    if (!state || this.deleted) return;
    const now = Date.now();

    if (state.status === "playing" && state.deadline !== null && now >= state.deadline) {
      log("info", "round.timeout", { code: state.code, round: state.round });
      await this.endRound();
    } else if (state.status === "voting" && state.deadline !== null && now >= state.deadline) {
      log("info", "voting.timeout", { code: state.code });
      await this.finishGame();
    }
    if (state.archiveRetryAt !== null && now >= state.archiveRetryAt) {
      await this.archiveGame();
    }
    if (now >= state.expiresAt) {
      if (this.archivePending()) {
        // Never drop a game that has not been archived yet.
        state.expiresAt = now + 3_600_000;
        this.saveState();
        log("warn", "room.cleanup_deferred", {
          code: state.code,
          completionId: state.completionId,
        });
      } else {
        await this.destroy();
        return;
      }
    }
    await this.scheduleAlarm();
  }

  private archivePending(): boolean {
    const row = this.sql
      .exec<{ status: string }>("SELECT status FROM completion LIMIT 1")
      .toArray()[0];
    return row !== undefined && row.status !== "complete";
  }

  private async destroy(): Promise<void> {
    const code = this.state?.code;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4004, "room expired");
      } catch {
        // ignore
      }
    }
    this.deleted = true;
    this.state = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    log("info", "room.deleted", { code });
  }

  private async scheduleAlarm(): Promise<void> {
    const state = this.state;
    if (!state) return;
    const candidates = [state.expiresAt];
    if ((state.status === "playing" || state.status === "voting") && state.deadline !== null) {
      candidates.push(state.deadline);
    }
    if (state.archiveRetryAt !== null) candidates.push(state.archiveRetryAt);
    await this.ctx.storage.setAlarm(Math.min(...candidates));
  }

  // -------------------------------------------------------------------------
  // Sync: snapshot or delta
  // -------------------------------------------------------------------------

  private sync(
    ws: WebSocket,
    playerId: string,
    lastSeq: number | null,
    stream: number | null,
  ): void {
    const player = this.playerById(playerId);
    const delta =
      lastSeq === null || !player || stream !== player.team
        ? null
        : this.deltaSince(player.team, lastSeq);
    if (delta) {
      this.send(ws, { type: "sync", mode: "delta", fromSeq: lastSeq!, events: delta });
    } else {
      this.send(ws, { type: "sync", mode: "snapshot", snapshot: this.buildSnapshot(playerId) });
    }
  }

  /**
   * Events of `stream` after `lastSeq`, or null when the client must load a
   * snapshot: the gap was pruned, is too large, or crosses a phase boundary.
   */
  private deltaSince(stream: number, lastSeq: number): RoomEvent[] | null {
    const state = this.requireState();
    const current = state.seqs[stream]!;
    if (lastSeq > current) return null;
    if (lastSeq === current) return [];
    const oldest = this.sql
      .exec<{ s: number | null }>(
        "SELECT MIN(seq) AS s FROM stream_events WHERE stream = ?",
        stream,
      )
      .one().s;
    if (oldest === null || lastSeq + 1 < oldest) return null;
    const rows = this.sql
      .exec<{ body: string }>(
        "SELECT body FROM stream_events WHERE stream = ? AND seq > ? ORDER BY seq LIMIT ?",
        stream,
        lastSeq,
        LIMITS.maxDeltaEvents + 1,
      )
      .toArray();
    if (rows.length > LIMITS.maxDeltaEvents) return null;
    const events = rows.map((r) => JSON.parse(r.body) as RoomEvent);
    if (events.some((e) => SNAPSHOT_BOUNDARY_EVENTS.has(e.type))) return null;
    return events;
  }

  private buildSnapshot(playerId: string): RoomSnapshot {
    const state = this.requireState();
    const players = this.players();
    const me = players.find((p) => p.id === playerId);
    const myTeam = me?.team ?? 0;
    const round = state.status === "playing" ? state.round : null;

    let doneIds: string[] = [];
    if (round !== null) {
      doneIds = this.sql
        .exec<{ player_id: string }>(
          "SELECT player_id FROM entries WHERE round = ? AND timed_out = 0",
          round,
        )
        .toArray()
        .map((r) => r.player_id);
    } else if (state.status === "voting") {
      doneIds = this.votersDone();
    }
    const done = new Set(doneIds);
    const online = new Set(
      this.ctx
        .getWebSockets()
        .filter((ws) => ws.readyState === WebSocket.OPEN)
        .map((ws) => (ws.deserializeAttachment() as Attachment).playerId),
    );

    let task: Task | null = null;
    const canvases: LiveCanvas[] = [];
    if (round !== null && me) {
      task = this.buildTask(me, round, players);
      if (roundKind(round) === "draw") {
        for (const p of players.filter((p) => p.team === myTeam)) {
          const chain = this.chainOf(p, round, players);
          canvases.push({ chain, playerId: p.id, segments: this.segmentsFor(round, chain) });
        }
      }
    }

    const revealed = state.status === "voting" || state.status === "finished";
    const myVotes = this.sql
      .exec<{ chain: number; success: number }>(
        "SELECT chain, success FROM votes WHERE voter_id = ? ORDER BY chain",
        playerId,
      )
      .toArray()
      .map((v) => ({ chain: v.chain, success: v.success === 1 }));
    const archive = this.sql
      .exec<{ status: ArchiveStatus }>("SELECT status FROM completion LIMIT 1")
      .toArray()[0];

    return {
      seq: state.seqs[myTeam]!,
      stream: myTeam,
      serverTime: Date.now(),
      room: {
        code: state.code,
        status: state.status,
        hostId: state.hostId,
        teamCount: state.teamCount,
        round,
        roundCount: state.roundCount,
        roundKind: round === null ? null : roundKind(round),
        deadline: state.status === "playing" || state.status === "voting" ? state.deadline : null,
        roundStartedAt:
          state.status === "playing" || state.status === "voting" ? state.phaseStartedAt : null,
        completionId: state.completionId,
        archiveStatus: archive?.status ?? null,
      },
      players: players.map((p) => ({
        id: p.id,
        name: p.name,
        order: p.order_index,
        team: p.team,
        connected: online.has(p.id),
        submitted: done.has(p.id),
      })),
      teams: Array.from({ length: state.teamCount }, (_, team) => {
        const score = state.scores?.find((s) => s.team === team);
        return {
          team,
          size: players.filter((p) => p.team === team).length,
          score: score?.score ?? null,
          rank: score?.rank ?? null,
        };
      }),
      you: { playerId, team: myTeam },
      task,
      canvases,
      chains: revealed ? this.chainSummaries(players) : null,
      myVotes,
    };
  }

  private chainSummaries(players: PlayerRow[]): ChainSummary[] {
    const entries = this.entries();
    return players.map((owner) => {
      const own = entries.filter((e) => e.chain === owner.order_index);
      const first = own.find((e) => e.round === 0);
      const last = own[own.length - 1];
      return {
        chain: owner.order_index,
        team: owner.team,
        ownerId: owner.id,
        first: first?.text ?? null,
        last: {
          kind: roundKind(last?.round ?? 0),
          text: last?.text ?? null,
        },
      };
    });
  }

  private buildTask(me: PlayerRow, round: number, players: PlayerRow[]): Task {
    const chain = this.chainOf(me, round, players);
    const own = this.sql
      .exec<{ text: string | null }>(
        "SELECT text FROM entries WHERE round = ? AND chain = ?",
        round,
        chain,
      )
      .toArray()[0];
    let prompt: Task["prompt"] = null;
    if (round > 0) {
      if (roundKind(round - 1) === "draw") {
        prompt = { kind: "drawing", segments: this.segmentsFor(round - 1, chain) };
      } else {
        const prev = this.sql
          .exec<{ text: string | null }>(
            "SELECT text FROM entries WHERE round = ? AND chain = ?",
            round - 1,
            chain,
          )
          .toArray()[0];
        prompt = { kind: "text", text: prev?.text ?? null };
      }
    }
    return {
      round,
      chain,
      kind: roundKind(round),
      prompt,
      submitted: own !== undefined,
      text: own?.text ?? null,
    };
  }

  private broadcastSnapshots(): void {
    for (const ws of this.ctx.getWebSockets()) {
      const { playerId } = ws.deserializeAttachment() as Attachment;
      this.send(ws, { type: "sync", mode: "snapshot", snapshot: this.buildSnapshot(playerId) });
    }
  }

  // -------------------------------------------------------------------------
  // Events and persistence helpers
  // -------------------------------------------------------------------------

  /**
   * Assigns the next `seq` in each target stream (default: all), stores the
   * event and any extra writes in one transaction, then sends it to every
   * connection whose team listens to that stream.
   */
  private appendEvent(
    body: RoomEventBody,
    options: { streams?: number[]; write?: (seq: number) => void } = {},
  ): void {
    const state = this.requireState();
    const streams = options.streams ?? STREAMS;
    const at = Date.now();
    const byStream = new Map<number, RoomEvent>();
    this.ctx.storage.transactionSync(() => {
      for (const stream of streams) {
        const seq = state.seqs[stream]! + 1;
        state.seqs[stream] = seq;
        const event = { ...body, seq, at } as RoomEvent;
        byStream.set(stream, event);
        this.sql.exec(
          "INSERT INTO stream_events (stream, seq, type, body, at) VALUES (?, ?, ?, ?, ?)",
          stream,
          seq,
          event.type,
          JSON.stringify(event),
          at,
        );
        if (seq % 100 === 0) {
          this.sql.exec(
            "DELETE FROM stream_events WHERE stream = ? AND seq <= ?",
            stream,
            seq - EVENT_RETENTION,
          );
        }
      }
      // Extra writes are keyed by the first stream's seq (strokes use their team stream).
      options.write?.(byStream.get(streams[0]!)!.seq);
      this.saveState();
    });

    const teams = new Map(this.players().map((p) => [p.id, p.team]));
    const frames = new Map<number, string>();
    for (const ws of this.ctx.getWebSockets()) {
      const { playerId } = ws.deserializeAttachment() as Attachment;
      const stream = teams.get(playerId);
      const event = stream === undefined ? undefined : byStream.get(stream);
      if (!event) continue;
      let frame = frames.get(stream!);
      if (!frame) {
        frame = JSON.stringify({ type: "event", event } satisfies ServerMessage);
        frames.set(stream!, frame);
      }
      try {
        ws.send(frame);
      } catch {
        // closed sockets are cleaned up by webSocketClose
      }
    }
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore
    }
  }

  private sendError(ws: WebSocket, code: ErrorCode, message: string, ref?: string): void {
    this.send(ws, { type: "error", code, message, ...(ref ? { ref } : {}) });
  }

  private takeToken(ws: WebSocket): boolean {
    const now = Date.now();
    const bucket = this.buckets.get(ws) ?? { tokens: LIMITS.rateBurst, last: now };
    bucket.tokens = Math.min(
      LIMITS.rateBurst,
      bucket.tokens + ((now - bucket.last) / 1000) * LIMITS.ratePerSecond,
    );
    bucket.last = now;
    this.buckets.set(ws, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  private async consumeTicket(ticket: string): Promise<string | null> {
    const payload = (await verifyToken(sessionSecret(this.env), ticket)) as TicketPayload | null;
    const now = Date.now();
    if (
      !payload ||
      payload.v !== 1 ||
      payload.d !== this.ctx.id.toString() ||
      typeof payload.e !== "number" ||
      payload.e < now ||
      typeof payload.n !== "string" ||
      !this.playerById(payload.p)
    ) {
      return null;
    }
    this.sql.exec("DELETE FROM used_tickets WHERE expires_at < ?", now);
    const used = this.sql
      .exec("SELECT 1 FROM used_tickets WHERE nonce = ?", payload.n)
      .toArray().length;
    if (used) return null;
    this.sql.exec(
      "INSERT INTO used_tickets (nonce, expires_at) VALUES (?, ?)",
      payload.n,
      payload.e,
    );
    return payload.p;
  }

  private segmentsFor(round: number, chain: number): Segment[] {
    return this.sql
      .exec<{ segments: string }>(
        "SELECT segments FROM strokes WHERE round = ? AND chain = ? ORDER BY id",
        round,
        chain,
      )
      .toArray()
      .flatMap((r) => JSON.parse(r.segments) as Segment[]);
  }

  private entries(): EntryRow[] {
    return this.sql
      .exec<EntryRow>(
        "SELECT round, chain, player_id, text, timed_out FROM entries ORDER BY chain, round",
      )
      .toArray();
  }

  private entryExists(round: number, chain: number): boolean {
    return (
      this.sql.exec("SELECT 1 FROM entries WHERE round = ? AND chain = ?", round, chain).toArray()
        .length > 0
    );
  }

  /** chain id -> team (a chain belongs to the team of the player who started it). */
  private teamOfChain(): Map<number, number> {
    return new Map(this.players().map((p) => [p.order_index, p.team]));
  }

  private teamSizes(): number[] {
    const state = this.requireState();
    const sizes = Array.from({ length: state.teamCount }, () => 0);
    for (const p of this.players()) sizes[p.team]! += 1;
    return sizes;
  }

  private insertPlayer(
    id: string,
    name: string,
    tokenHash: string,
    order: number,
    team: number,
    now: number,
  ) {
    this.sql.exec(
      "INSERT INTO players (id, name, token_hash, order_index, team, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      name,
      tokenHash,
      order,
      team,
      now,
    );
  }

  private players(): PlayerRow[] {
    return this.sql
      .exec<PlayerRow>(`SELECT ${PLAYER_COLUMNS} FROM players ORDER BY order_index`)
      .toArray();
  }

  private playerCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM players").one().n;
  }

  private playerById(id: string): PlayerRow | undefined {
    return this.sql
      .exec<PlayerRow>(`SELECT ${PLAYER_COLUMNS} FROM players WHERE id = ?`, id)
      .toArray()[0];
  }

  private async playerByToken(token: string): Promise<PlayerRow | undefined> {
    if (!token) return undefined;
    const hash = await sha256Hex(token);
    return this.sql
      .exec<PlayerRow>(`SELECT ${PLAYER_COLUMNS} FROM players WHERE token_hash = ?`, hash)
      .toArray()[0];
  }

  private loadState(): RoomState | null {
    const row = this.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'state'")
      .toArray()[0];
    if (!row) return null;
    // Upgrade state written by older versions.
    const raw = JSON.parse(row.value) as RoomState & {
      seq?: number;
      enqueueRetryAt?: number | null;
    };
    const { enqueueRetryAt, ...rest } = raw;
    return {
      ...rest,
      archiveRetryAt: raw.archiveRetryAt ?? enqueueRetryAt ?? null,
      teamCount: raw.teamCount ?? 1,
      seqs: raw.seqs ?? STREAMS.map((i) => (i === 0 ? (raw.seq ?? 0) : 0)),
      phaseStartedAt: raw.phaseStartedAt ?? null,
      scores: raw.scores ?? null,
    };
  }

  private saveState(): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify(this.state),
    );
  }

  private requireState(): RoomState {
    if (!this.state || this.deleted) throw new ClientError("invalid_state", "room not found");
    return this.state;
  }
}

/** Team with the fewest players (lowest index on ties). */
export function smallestTeam(players: { team: number }[], teamCount: number): number {
  const sizes = Array.from({ length: teamCount }, () => 0);
  for (const p of players) if (p.team < teamCount) sizes[p.team]! += 1;
  return sizes.indexOf(Math.min(...sizes));
}

async function newCredentials() {
  const playerId = randomId(9);
  const token = randomId(32);
  return { playerId, token, tokenHash: await sha256Hex(token) };
}

function notFound(): { ok: false; code: string; message: string } {
  return { ok: false, code: "not_found", message: "room not found" };
}
