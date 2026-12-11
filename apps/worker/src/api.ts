import { Hono, type Context } from "hono";
import type { z } from "zod";
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  createRoomRequestSchema,
  joinRoomRequestSchema,
  roomCodeSchema,
  type GameResult,
  type GameResultChain,
  type PlayerCredentials,
  type Segment,
  type TicketResponse,
} from "@dt/protocol";
import { renderSvg } from "./archive/svg";
import { readConfig, roomNamespace, sessionSecret } from "./config";
import { hmacSign, hmacVerify, randomString, sha256Hex } from "./crypto";
import { GamesRepository } from "./db/games-repo";
import { RoomsRepository } from "./db/rooms-repo";
import { errorMessage, log } from "./log";

type AppEnv = { Bindings: Env };
type Ctx = Context<AppEnv>;

const MAX_BODY_BYTES = 4 * 1024;
const IMAGE_URL_TTL_MS = 15 * 60_000;

class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 500 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function readBody<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T>> {
  const length = Number(c.req.header("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) throw new HttpError(413, "too_large", "request body too large");
  const text = await c.req.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "too_large", "request body too large");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new HttpError(400, "bad_request", "invalid JSON");
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new HttpError(400, "bad_request", result.error.issues[0]?.message ?? "invalid body");
  }
  return result.data;
}

function parseCode(c: Ctx): string {
  const result = roomCodeSchema.safeParse(c.req.param("code"));
  if (!result.success) throw new HttpError(404, "not_found", "room not found");
  return result.data;
}

function bearer(c: Ctx): string {
  const header = c.req.header("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(header);
  if (!match) throw new HttpError(401, "unauthorized", "missing bearer token");
  return match[1]!;
}

async function roomStub(c: Ctx, code: string) {
  const doId = await new RoomsRepository(c.env.DB).find(code, Date.now());
  if (!doId) throw new HttpError(404, "not_found", "room not found");
  const ns = roomNamespace(c.env);
  return ns.get(ns.idFromString(doId));
}

function rpcError(result: { code: string; message: string }): HttpError {
  const status =
    result.code === "not_found"
      ? 404
      : result.code === "unauthorized"
        ? 401
        : result.code === "forbidden"
          ? 403
          : 409;
  return new HttpError(status, result.code, result.message);
}

const imagePayload = (id: string, chain: number, round: number, exp: number) =>
  `img:${id}:${chain}:${round}:${exp}`;

export const app = new Hono<AppEnv>().basePath("/api");

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status);
  }
  log("error", "http.unhandled", { path: c.req.path, error: errorMessage(err) });
  return c.json({ error: { code: "internal", message: "internal error" } }, 500);
});

app.use(async (c, next) => {
  await next();
  c.header("Cache-Control", c.res.headers.get("Cache-Control") ?? "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

app.get("/health", (c) => c.json({ ok: true, environment: c.env.ENVIRONMENT }));

app.post("/rooms", async (c) => {
  const { name, teamCount } = await readBody(c, createRoomRequestSchema);
  sessionSecret(c.env); // fail fast on misconfiguration
  const rooms = new RoomsRepository(c.env.DB);
  const ns = roomNamespace(c.env);
  const now = Date.now();
  const expiresAt = now + readConfig(c.env).roomTtlMs;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomString(ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH);
    const id = ns.newUniqueId();
    if (!(await rooms.claim(code, id.toString(), now, expiresAt))) continue;
    const result = await ns.get(id).initialize(code, name, teamCount);
    if (!result.ok) {
      await rooms.release(code, id.toString());
      throw rpcError(result);
    }
    const body: PlayerCredentials = { code, playerId: result.playerId, token: result.token };
    return c.json(body, 201);
  }
  throw new HttpError(503, "unavailable", "could not allocate a room code");
});

app.post("/rooms/:code/join", async (c) => {
  const code = parseCode(c);
  const { name } = await readBody(c, joinRoomRequestSchema);
  const result = await (await roomStub(c, code)).join(name);
  if (!result.ok) throw rpcError(result);
  const body: PlayerCredentials = { code, playerId: result.playerId, token: result.token };
  return c.json(body, 201);
});

app.post("/rooms/:code/ticket", async (c) => {
  const code = parseCode(c);
  const token = bearer(c);
  const result = await (await roomStub(c, code)).issueTicket(token);
  if (!result.ok) throw rpcError(result);
  const body: TicketResponse = { ticket: result.ticket, expiresAt: result.expiresAt };
  return c.json(body);
});

app.get("/rooms/:code/ws", async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    throw new HttpError(400, "bad_request", "expected a WebSocket upgrade");
  }
  const code = parseCode(c);
  const stub = await roomStub(c, code);
  return stub.fetch(c.req.raw);
});

app.get("/games/:id", async (c) => {
  const id = c.req.param("id");
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new HttpError(404, "not_found", "game not found");
  const tokenHash = await sha256Hex(bearer(c));
  const games = new GamesRepository(c.env.DB);
  const game = await games.get(id);
  // Same answer for "missing" and "not yours", so ids cannot be probed.
  if (!game || !(await games.isParticipant(id, tokenHash))) {
    throw new HttpError(403, "forbidden", "you cannot view this game");
  }
  const players = await games.players(id);
  const names = new Map(players.map((p) => [p.player_id, p.name]));
  const chains: GameResultChain[] = [];
  let teams: GameResult["teams"] = [];
  if (game.status === "complete") {
    teams = (await games.teams(id)).map((t) => ({
      team: t.team_index,
      score: t.score,
      rank: t.team_rank,
    }));
    const judgments = new Map(
      (await games.voteCounts(id)).map((v) => [v.chain_index, { yes: v.yes, total: v.total }]),
    );
    const secret = sessionSecret(c.env);
    // Rounded so that URLs (and the browser cache) are stable for a few minutes.
    const exp = Math.ceil((Date.now() + IMAGE_URL_TTL_MS) / 300_000) * 300_000;
    for (const e of await games.entries(id)) {
      let chain = chains[e.chain_index];
      if (!chain) {
        const owner = players.find((p) => p.player_order === e.chain_index);
        chain = chains[e.chain_index] = {
          chain: e.chain_index,
          team: e.team_index,
          judgments: judgments.get(e.chain_index) ?? { yes: 0, total: 0 },
          ownerId: owner?.player_id ?? "",
          ownerName: owner?.name ?? "",
          entries: [],
        };
      }
      let imageUrl: string | null = null;
      if (e.has_drawing) {
        const sig = await hmacSign(secret, imagePayload(id, e.chain_index, e.round_index, exp));
        imageUrl = `/api/games/${id}/drawings/${e.chain_index}-${e.round_index}.svg?exp=${exp}&sig=${sig}`;
      }
      chain.entries.push({
        round: e.round_index,
        playerId: e.player_id,
        playerName: names.get(e.player_id) ?? "",
        kind: e.kind,
        text: e.text,
        imageUrl,
        timedOut: e.timed_out === 1,
      });
    }
  }
  const body: GameResult = {
    completionId: id,
    status: game.status,
    roomCode: game.room_code,
    startedAt: game.started_at,
    finishedAt: game.finished_at,
    teamCount: game.team_count,
    players: players.map((p) => ({ id: p.player_id, name: p.name, team: p.team_index })),
    teams,
    chains: chains.filter(Boolean),
  };
  return c.json(body);
});

/** Drawings are served through short-lived signed URLs so that <img> works without headers. */
app.get("/games/:id/drawings/:file", async (c) => {
  const id = c.req.param("id");
  const match = /^(\d{1,2})-(\d{1,2})\.svg$/.exec(c.req.param("file"));
  const exp = Number(c.req.query("exp"));
  const sig = c.req.query("sig") ?? "";
  if (!match || !/^[0-9a-f-]{36}$/.test(id) || !Number.isFinite(exp) || exp < Date.now()) {
    throw new HttpError(403, "forbidden", "invalid or expired link");
  }
  const chain = Number(match[1]);
  const round = Number(match[2]);
  const ok = await hmacVerify(sessionSecret(c.env), imagePayload(id, chain, round, exp), sig);
  if (!ok) throw new HttpError(403, "forbidden", "invalid or expired link");
  const drawing = await new GamesRepository(c.env.DB).drawing(id, chain, round);
  if (drawing === null) throw new HttpError(404, "not_found", "drawing not found");
  return new Response(renderSvg(JSON.parse(drawing) as Segment[]), {
    headers: {
      "Content-Type": "image/svg+xml",
      "Cache-Control": "private, max-age=300",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

app.all("*", () => {
  throw new HttpError(404, "not_found", "no such endpoint");
});
