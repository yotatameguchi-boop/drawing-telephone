import { DurableObject } from "cloudflare:workers";
import {
  LIMITS,
  SNAPSHOT_BOUNDARY_EVENTS,
  chainFor,
  clientMessageSchema,
  roundCountFor,
  roundKind,
  segmentPointCount,
  type ArchiveStatus,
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
} from "@dt/protocol";
import type { CompletionMessage, CompletionPayload } from "../archive/types";
import { readConfig, sessionSecret, type AppConfig } from "../config";
import { randomId, sha256Hex, signToken, verifyToken } from "../crypto";
import { errorMessage, log } from "../log";
import { migrate } from "./schema";

const TICKET_TTL_MS = 60_000;
const EVENT_RETENTION = 2_000;
const ENQUEUE_RETRY_MS = 30_000;
/** Grace period for network latency after a round deadline. */
const DEADLINE_GRACE_MS = 1_500;

interface RoomState {
  code: string;
  status: RoomStatus;
  hostId: string;
  createdAt: number;
  expiresAt: number;
  seq: number;
  round: number | null;
  roundCount: number | null;
  deadline: number | null;
  completionId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** When to retry sending the completion message, if a send failed. */
  enqueueRetryAt: number | null;
}

interface PlayerRow {
  id: string;
  name: string;
  token_hash: string;
  order_index: number;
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

  async initialize(code: string, hostName: string): Promise<JoinResult> {
    if (this.deleted || this.state) {
      return { ok: false, code: "conflict", message: "room already initialized" };
    }
    const now = Date.now();
    const { playerId, token, tokenHash } = await newCredentials();
    this.state = {
      code,
      status: "lobby",
      hostId: playerId,
      createdAt: now,
      expiresAt: now + this.config.roomTtlMs,
      seq: 0,
      round: null,
      roundCount: null,
      deadline: null,
      completionId: null,
      startedAt: null,
      finishedAt: null,
      enqueueRetryAt: null,
    };
    this.ctx.storage.transactionSync(() => {
      this.insertPlayer(playerId, hostName, tokenHash, 0, now);
      this.saveState();
    });
    await this.scheduleAlarm();
    log("info", "room.created", { code, playerId });
    return { ok: true, playerId, token };
  }

  async join(name: string): Promise<JoinResult> {
    const state = this.state;
    if (!state || this.deleted) return notFound();
    if (state.status !== "lobby") {
      return { ok: false, code: "game_started", message: "the game has already started" };
    }
    const count = this.playerCount();
    if (count >= LIMITS.maxPlayers) {
      return { ok: false, code: "room_full", message: "the room is full" };
    }
    const now = Date.now();
    const { playerId, token, tokenHash } = await newCredentials();
    this.ctx.storage.transactionSync(() => {
      this.insertPlayer(playerId, name, tokenHash, count, now);
    });
    this.appendEvent({
      type: "player_joined",
      player: { id: playerId, name, order: count, connected: false },
    });
    log("info", "room.joined", { code: state.code, playerId, players: count + 1 });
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

  async getCompletionPayload(completionId: string): Promise<CompletionPayload> {
    const state = this.requireState();
    if (state.completionId !== completionId || state.status !== "finished") {
      throw new Error(`completion ${completionId} not available in this room`);
    }
    const entries = this.sql
      .exec<{
        round: number;
        chain: number;
        player_id: string;
        kind: string;
        text: string | null;
        timed_out: number;
      }>("SELECT round, chain, player_id, kind, text, timed_out FROM entries ORDER BY chain, round")
      .toArray()
      .map((e) => ({
        round: e.round,
        chain: e.chain,
        playerId: e.player_id,
        kind: roundKind(e.round),
        text: e.text,
        timedOut: e.timed_out === 1,
        segments: roundKind(e.round) === "draw" ? this.segmentsFor(e.round, e.chain) : null,
      }));
    return { completionId, entries };
  }

  /** Called by the queue consumer to report the archive outcome. */
  async markArchive(completionId: string, status: ArchiveStatus, error?: string): Promise<void> {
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
    const size =
      typeof raw === "string" ? new TextEncoder().encode(raw).byteLength : raw.byteLength;
    if (typeof raw !== "string") {
      return this.sendError(ws, "bad_request", "binary frames are not supported");
    }
    if (size > LIMITS.maxMessageBytes) {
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
        return this.sync(ws, playerId, msg.lastSeq);
      case "start":
        return this.startGame(playerId);
      case "stroke":
        return this.addStroke(playerId, msg.round, msg.batchId, msg.segments);
      case "clear":
        return this.clearCanvas(playerId, msg.round, msg.batchId);
      case "submit":
        return this.submit(playerId, msg.round, msg.text);
    }
  }

  private async startGame(playerId: string): Promise<void> {
    const state = this.requireState();
    if (state.hostId !== playerId) throw new ClientError("forbidden", "only the host can start");
    if (state.status !== "lobby") throw new ClientError("invalid_state", "already started");
    const players = this.playerCount();
    if (players < LIMITS.minPlayers) {
      throw new ClientError("invalid_state", `at least ${LIMITS.minPlayers} players are needed`);
    }
    state.status = "playing";
    state.roundCount = roundCountFor(players);
    state.completionId = crypto.randomUUID();
    state.startedAt = Date.now();
    this.saveState();
    this.appendEvent({
      type: "game_started",
      completionId: state.completionId,
      roundCount: state.roundCount,
    });
    log("info", "game.started", { code: state.code, players, completionId: state.completionId });
    await this.startRound(0);
  }

  private async startRound(round: number): Promise<void> {
    const state = this.requireState();
    const kind = roundKind(round);
    const seconds = kind === "draw" ? this.config.drawSeconds : this.config.writeSeconds;
    state.round = round;
    state.deadline = Date.now() + seconds * 1000;
    this.saveState();
    this.appendEvent({ type: "round_started", round, kind, deadline: state.deadline });
    this.broadcastSnapshots();
    await this.scheduleAlarm();
  }

  /** Which chain this player works on in the current round, after validating the turn. */
  private currentTurn(playerId: string, round: number): { chain: number; kind: string } {
    const state = this.requireState();
    if (state.status !== "playing" || state.round === null) {
      throw new ClientError("invalid_state", "the game is not running");
    }
    if (round !== state.round) throw new ClientError("wrong_round", "that round is over");
    const player = this.playerById(playerId);
    if (!player) throw new ClientError("forbidden", "not a player of this room");
    const chain = chainFor(player.order_index, round, this.playerCount());
    if (this.entryExists(round, chain)) {
      throw new ClientError("already_submitted", "you already submitted this round");
    }
    return { chain, kind: roundKind(round) };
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
    this.appendEvent({ type: "stroke", round, chain, playerId, batchId, segments }, (seq) => {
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
    });
  }

  private clearCanvas(playerId: string, round: number, batchId: string): void {
    const { chain, kind } = this.currentTurn(playerId, round);
    if (kind !== "draw") throw new ClientError("not_your_turn", "this is not a drawing round");
    this.appendEvent({ type: "cleared", round, chain, playerId, batchId }, () => {
      this.sql.exec("DELETE FROM strokes WHERE round = ? AND chain = ?", round, chain);
    });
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
    this.appendEvent({ type: "submitted", round, playerId }, () => {
      this.sql.exec(
        "INSERT INTO entries (round, chain, player_id, kind, text, timed_out, submitted_at) VALUES (?, ?, ?, ?, ?, 0, ?)",
        round,
        chain,
        playerId,
        kind,
        kind === "draw" ? null : text!,
        Date.now(),
      );
    });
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
        const chain = chainFor(p.order_index, round, players.length);
        // Drawings keep whatever was drawn before the deadline.
        this.sql.exec(
          "INSERT OR IGNORE INTO entries (round, chain, player_id, kind, text, timed_out, submitted_at) VALUES (?, ?, ?, ?, NULL, 1, ?)",
          round,
          chain,
          p.id,
          roundKind(round),
          now,
        );
      }
    });
    if (round + 1 < (state.roundCount ?? 0)) {
      await this.startRound(round + 1);
    } else {
      await this.finishGame();
    }
  }

  private async finishGame(): Promise<void> {
    const state = this.requireState();
    const now = Date.now();
    state.status = "finished";
    state.round = null;
    state.deadline = null;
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
    log("info", "game.finished", { code: state.code, completionId });
    await this.enqueueCompletion();
  }

  /** Sends the completion message; on failure the alarm retries later. */
  private async enqueueCompletion(): Promise<void> {
    const state = this.requireState();
    const completionId = state.completionId;
    if (!completionId || state.startedAt === null || state.finishedAt === null) return;
    const message: CompletionMessage = {
      completionId,
      doId: this.ctx.id.toString(),
      roomCode: state.code,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      roundCount: state.roundCount ?? 0,
      players: this.players().map((p) => ({
        id: p.id,
        name: p.name,
        order: p.order_index,
        tokenHash: p.token_hash,
      })),
    };
    this.sql.exec(
      "UPDATE completion SET enqueue_attempts = enqueue_attempts + 1, updated_at = ? WHERE completion_id = ?",
      Date.now(),
      completionId,
    );
    try {
      await this.env.COMPLETION_QUEUE.send(message, { contentType: "json" });
      this.sql.exec(
        "UPDATE completion SET enqueued = 1, last_error = NULL WHERE completion_id = ?",
        completionId,
      );
      state.enqueueRetryAt = null;
      log("info", "completion.enqueued", { code: state.code, completionId });
    } catch (err) {
      this.sql.exec(
        "UPDATE completion SET last_error = ? WHERE completion_id = ?",
        errorMessage(err),
        completionId,
      );
      state.enqueueRetryAt = Date.now() + ENQUEUE_RETRY_MS;
      log("error", "completion.enqueue_failed", { completionId, error: errorMessage(err) });
    }
    this.saveState();
    await this.scheduleAlarm();
  }

  // -------------------------------------------------------------------------
  // Alarm: round deadlines, enqueue retries and cleanup share one alarm.
  // -------------------------------------------------------------------------

  override async alarm(): Promise<void> {
    const state = this.state;
    if (!state || this.deleted) return;
    const now = Date.now();

    if (state.status === "playing" && state.deadline !== null && now >= state.deadline) {
      log("info", "round.timeout", { code: state.code, round: state.round });
      await this.endRound();
    }
    if (state.enqueueRetryAt !== null && now >= state.enqueueRetryAt) {
      await this.enqueueCompletion();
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
    if (state.status === "playing" && state.deadline !== null) candidates.push(state.deadline);
    if (state.enqueueRetryAt !== null) candidates.push(state.enqueueRetryAt);
    await this.ctx.storage.setAlarm(Math.min(...candidates));
  }

  // -------------------------------------------------------------------------
  // Sync: snapshot or delta
  // -------------------------------------------------------------------------

  private sync(ws: WebSocket, playerId: string, lastSeq: number | null): void {
    const delta = lastSeq === null ? null : this.deltaSince(lastSeq);
    if (delta) {
      this.send(ws, { type: "sync", mode: "delta", fromSeq: lastSeq!, events: delta });
    } else {
      this.send(ws, { type: "sync", mode: "snapshot", snapshot: this.buildSnapshot(playerId) });
    }
  }

  /**
   * Events after `lastSeq`, or null when the client must load a snapshot:
   * the gap was pruned, is too large, or crosses a round/game boundary.
   */
  private deltaSince(lastSeq: number): RoomEvent[] | null {
    const state = this.requireState();
    if (lastSeq > state.seq) return null;
    if (lastSeq === state.seq) return [];
    const oldest = this.sql.exec<{ s: number | null }>("SELECT MIN(seq) AS s FROM events").one().s;
    if (oldest === null || lastSeq + 1 < oldest) return null;
    const rows = this.sql
      .exec<{ body: string }>(
        "SELECT body FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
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
    const round = state.status === "playing" ? state.round : null;
    const submittedIds = new Set(
      round === null
        ? []
        : this.sql
            .exec<{ player_id: string }>(
              "SELECT player_id FROM entries WHERE round = ? AND timed_out = 0",
              round,
            )
            .toArray()
            .map((r) => r.player_id),
    );
    const online = new Set(
      this.ctx
        .getWebSockets()
        .filter((ws) => ws.readyState === WebSocket.OPEN)
        .map((ws) => (ws.deserializeAttachment() as Attachment).playerId),
    );
    const me = players.find((p) => p.id === playerId);
    let task: Task | null = null;
    const canvases: LiveCanvas[] = [];
    if (round !== null && me) {
      task = this.buildTask(me, round, players.length);
      if (roundKind(round) === "draw") {
        for (const p of players) {
          const chain = chainFor(p.order_index, round, players.length);
          canvases.push({ chain, playerId: p.id, segments: this.segmentsFor(round, chain) });
        }
      }
    }
    const archive = this.sql
      .exec<{ status: ArchiveStatus }>("SELECT status FROM completion LIMIT 1")
      .toArray()[0];
    return {
      seq: state.seq,
      serverTime: Date.now(),
      room: {
        code: state.code,
        status: state.status,
        hostId: state.hostId,
        round,
        roundCount: state.roundCount,
        roundKind: round === null ? null : roundKind(round),
        deadline: state.status === "playing" ? state.deadline : null,
        roundStartedAt:
          round === null || state.deadline === null
            ? null
            : state.deadline -
              (roundKind(round) === "draw" ? this.config.drawSeconds : this.config.writeSeconds) *
                1000,
        completionId: state.completionId,
        archiveStatus: archive?.status ?? null,
      },
      players: players.map((p) => ({
        id: p.id,
        name: p.name,
        order: p.order_index,
        connected: online.has(p.id),
        submitted: submittedIds.has(p.id),
      })),
      you: { playerId },
      task,
      canvases,
    };
  }

  private buildTask(me: PlayerRow, round: number, playerCount: number): Task {
    const chain = chainFor(me.order_index, round, playerCount);
    const own = this.sql
      .exec<{ text: string | null; timed_out: number }>(
        "SELECT text, timed_out FROM entries WHERE round = ? AND chain = ?",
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
   * Assigns the next `seq`, stores the event (and any extra writes) in one
   * transaction, then broadcasts it to every connection in the room.
   */
  private appendEvent(body: RoomEventBody, write?: (seq: number) => void): RoomEvent {
    const state = this.requireState();
    const event = { ...body, seq: state.seq + 1, at: Date.now() } as RoomEvent;
    this.ctx.storage.transactionSync(() => {
      write?.(event.seq);
      this.sql.exec(
        "INSERT INTO events (seq, type, body, at) VALUES (?, ?, ?, ?)",
        event.seq,
        event.type,
        JSON.stringify(event),
        event.at,
      );
      if (event.seq % 100 === 0) {
        this.sql.exec("DELETE FROM events WHERE seq <= ?", event.seq - EVENT_RETENTION);
      }
      state.seq = event.seq;
      this.saveState();
    });
    const frame = JSON.stringify({ type: "event", event } satisfies ServerMessage);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(frame);
      } catch {
        // closed sockets are cleaned up by webSocketClose
      }
    }
    return event;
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
        "SELECT segments FROM strokes WHERE round = ? AND chain = ? ORDER BY seq",
        round,
        chain,
      )
      .toArray()
      .flatMap((r) => JSON.parse(r.segments) as Segment[]);
  }

  private entryExists(round: number, chain: number): boolean {
    return (
      this.sql.exec("SELECT 1 FROM entries WHERE round = ? AND chain = ?", round, chain).toArray()
        .length > 0
    );
  }

  private insertPlayer(id: string, name: string, tokenHash: string, order: number, now: number) {
    this.sql.exec(
      "INSERT INTO players (id, name, token_hash, order_index, joined_at) VALUES (?, ?, ?, ?, ?)",
      id,
      name,
      tokenHash,
      order,
      now,
    );
  }

  private players(): PlayerRow[] {
    return this.sql
      .exec<PlayerRow>("SELECT id, name, token_hash, order_index FROM players ORDER BY order_index")
      .toArray();
  }

  private playerCount(): number {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM players").one().n;
  }

  private playerById(id: string): PlayerRow | undefined {
    return this.sql
      .exec<PlayerRow>("SELECT id, name, token_hash, order_index FROM players WHERE id = ?", id)
      .toArray()[0];
  }

  private async playerByToken(token: string): Promise<PlayerRow | undefined> {
    if (!token) return undefined;
    const hash = await sha256Hex(token);
    return this.sql
      .exec<PlayerRow>(
        "SELECT id, name, token_hash, order_index FROM players WHERE token_hash = ?",
        hash,
      )
      .toArray()[0];
  }

  private loadState(): RoomState | null {
    const row = this.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'state'")
      .toArray()[0];
    return row ? (JSON.parse(row.value) as RoomState) : null;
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

async function newCredentials() {
  const playerId = randomId(9);
  const token = randomId(32);
  return { playerId, token, tokenHash: await sha256Hex(token) };
}

function notFound(): { ok: false; code: string; message: string } {
  return { ok: false, code: "not_found", message: "room not found" };
}
