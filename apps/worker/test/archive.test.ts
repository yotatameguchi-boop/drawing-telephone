import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { GameResult } from "@dt/protocol";
import { archiveCompletion, retryDelaySeconds, type ArchiveDeps } from "../src/archive/archiver";
import type { CompletionMessage, CompletionPayload } from "../src/archive/types";
import { roomNamespace } from "../src/config";
import { sha256Hex } from "../src/crypto";
import { GamesRepository } from "../src/db/games-repo";
import { RoomsRepository } from "../src/db/rooms-repo";
import type { RoomDO } from "../src/room/room-do";
import {
  api,
  createRoom,
  isSnapshot,
  playRound,
  segment,
  setupRoom,
  startGame,
  waitFor,
} from "./helpers";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function fixture(): Promise<{ msg: CompletionMessage; payload: CompletionPayload }> {
  const completionId = crypto.randomUUID();
  const players = await Promise.all(
    ["p0", "p1"].map(async (id, order) => ({
      id,
      name: `Player ${order}`,
      order,
      team: 0,
      tokenHash: await sha256Hex(`token-${completionId}-${id}`),
    })),
  );
  const msg: CompletionMessage = {
    completionId,
    roomCode: "ABCDEF",
    startedAt: 1_000,
    finishedAt: 2_000,
    roundCount: 3,
    teamCount: 1,
    players,
  };
  const payload: CompletionPayload = {
    completionId,
    entries: [0, 1].flatMap((chain) => [
      {
        round: 0,
        chain,
        team: 0,
        playerId: `p${chain}`,
        kind: "write",
        text: "cat",
        timedOut: false,
        segments: null,
      },
      {
        round: 1,
        chain,
        team: 0,
        playerId: `p${1 - chain}`,
        kind: "draw",
        text: null,
        timedOut: false,
        segments: [segment("s", [0, 0, 100, 100])],
      },
      {
        round: 2,
        chain,
        team: 0,
        playerId: `p${chain}`,
        kind: "guess",
        text: "dog",
        timedOut: false,
        segments: null,
      },
    ]),
    votes: [],
    scores: [],
  };
  return { msg, payload };
}

interface Notified {
  status: string;
  error?: string;
}

function fakeDeps(payload: CompletionPayload, overrides: Partial<ArchiveDeps> = {}) {
  const notified: Notified[] = [];
  const deps: ArchiveDeps = {
    games: new GamesRepository(env.DB),
    loadPayload: async () => payload,
    notify: async (_msg, status, error) => {
      notified.push({ status, ...(error ? { error } : {}) });
    },
    now: () => Date.now(),
    ...overrides,
  };
  return { deps, notified };
}

async function counts(completionId: string) {
  const q = (sql: string) =>
    env.DB.prepare(sql)
      .bind(completionId)
      .first<{ n: number }>()
      .then((r) => r!.n);
  return {
    games: await q("SELECT COUNT(*) AS n FROM games WHERE completion_id = ?"),
    players: await q("SELECT COUNT(*) AS n FROM game_players WHERE completion_id = ?"),
    entries: await q("SELECT COUNT(*) AS n FROM game_entries WHERE completion_id = ?"),
    drawings: await q(
      "SELECT COUNT(*) AS n FROM game_entries WHERE completion_id = ? AND drawing IS NOT NULL",
    ),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("archive", () => {
  it("does not duplicate data when archiving runs again", async () => {
    const { msg, payload } = await fixture();
    const { deps } = fakeDeps(payload);

    expect(await archiveCompletion(msg, deps)).toBe("archived");
    expect(await archiveCompletion(msg, deps)).toBe("duplicate");
    expect(await archiveCompletion(msg, deps)).toBe("duplicate");

    expect(await counts(msg.completionId)).toEqual({
      games: 1,
      players: 2,
      entries: 6,
      drawings: 2,
    });
    const game = await new GamesRepository(env.DB).get(msg.completionId);
    expect(game?.status).toBe("complete");
    expect(game?.attempts).toBe(1); // later runs short-circuit
  });

  it("recovers after the game data cannot be read", async () => {
    const { msg, payload } = await fixture();
    let failures = 1;
    const { deps, notified } = fakeDeps(payload, {
      loadPayload: async () => {
        if (failures-- > 0) throw new Error("storage unavailable");
        return payload;
      },
    });
    const games = new GamesRepository(env.DB);

    await expect(archiveCompletion(msg, deps)).rejects.toThrow("storage unavailable");
    const failed = await games.get(msg.completionId);
    expect(failed?.status).toBe("failed");
    expect(failed?.last_error).toBe("storage unavailable");
    expect(notified.at(-1)?.status).toBe("failed");

    expect(await archiveCompletion(msg, deps)).toBe("archived");
    const done = await games.get(msg.completionId);
    expect(done?.status).toBe("complete");
    expect(done?.attempts).toBe(2);
    expect(done?.last_error).toBeNull();
    expect(notified.at(-1)?.status).toBe("complete");
    expect(await counts(msg.completionId)).toMatchObject({ games: 1, entries: 6, drawings: 2 });
  });

  it("recovers after a D1 write failure without partial rows", async () => {
    const { msg, payload } = await fixture();
    const real = new GamesRepository(env.DB);
    let failures = 1;
    const games: ArchiveDeps["games"] = {
      get: (id) => real.get(id),
      beginAttempt: (m, now) => real.beginAttempt(m, now),
      markFailed: (id, e, now) => real.markFailed(id, e, now),
      complete: async (...args) => {
        if (failures-- > 0) throw new Error("D1_ERROR: database is locked");
        return real.complete(...args);
      },
    };
    const { deps } = fakeDeps(payload, { games });

    await expect(archiveCompletion(msg, deps)).rejects.toThrow("database is locked");
    expect((await real.get(msg.completionId))?.status).toBe("failed");
    // The batch is atomic: no entries were written by the failed attempt.
    expect((await counts(msg.completionId)).entries).toBe(0);

    await archiveCompletion(msg, deps);
    expect((await real.get(msg.completionId))?.status).toBe("complete");
    expect((await counts(msg.completionId)).entries).toBe(6);
  });

  it("backs off exponentially, capped at 5 minutes", () => {
    expect([1, 2, 3, 4, 10].map(retryDelaySeconds)).toEqual([5, 10, 20, 40, 300]);
  });

  it("retries from the room's alarm until D1 accepts the game", async () => {
    const room = await setupRoom(["Alice", "Bob"]);
    // Break D1 for the duration of the game.
    await env.DB.exec("ALTER TABLE game_entries RENAME TO game_entries_off");
    let snaps = await startGame(room.clients);
    while (snaps[0]!.room.status === "playing") snaps = await playRound(room.clients, snaps);
    const completionId = snaps[0]!.room.completionId!;
    const client = room.clients[0]!;
    await waitFor(async () =>
      client.messages.some(
        (m) => m.type === "event" && m.event.type === "archive" && m.event.status === "failed",
      ),
    );
    expect((await new GamesRepository(env.DB).get(completionId))?.status).toBe("failed");

    // D1 is back: the next alarm archives the game.
    await env.DB.exec("ALTER TABLE game_entries_off RENAME TO game_entries");
    const doId = await new RoomsRepository(env.DB).find(room.code, Date.now());
    const ns = roomNamespace(env);
    const stub = ns.get(ns.idFromString(doId!));
    await runInDurableObject(stub, (instance: RoomDO) => {
      (instance as unknown as { state: { archiveRetryAt: number } }).state.archiveRetryAt =
        Date.now() - 1;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await waitFor(async () =>
      client.messages.some(
        (m) => m.type === "event" && m.event.type === "archive" && m.event.status === "complete",
      ),
    );
    expect(await counts(completionId)).toMatchObject({ games: 1, entries: 6, drawings: 2 });
  });
});

describe("full game: room -> D1 -> results", () => {
  async function playFullGame() {
    const room = await setupRoom(["Alice", "Bob"]);
    let snaps = await startGame(room.clients);
    while (snaps[0]!.room.status === "playing") snaps = await playRound(room.clients, snaps);
    const completionId = snaps[0]!.room.completionId!;
    // The room archives to D1 itself and reports the outcome to every player.
    for (const c of room.clients) {
      await waitFor(async () =>
        c.messages.some(
          (m) => m.type === "event" && m.event.type === "archive" && m.event.status === "complete",
        ),
      );
    }
    return { ...room, completionId };
  }

  it("stores results and images, and shows them to participants", async () => {
    const { creds, clients, completionId } = await playFullGame();
    expect(await counts(completionId)).toEqual({
      games: 1,
      players: 2,
      entries: 6,
      drawings: 2,
    });

    // A reconnecting player sees the finished game and archive status.
    clients[0]!.send({ type: "hello", lastSeq: null, stream: null });
    const snap = await clients[0]!.next(isSnapshot);
    expect(snap.snapshot.room).toMatchObject({ status: "finished", archiveStatus: "complete" });

    const res = await api(`/api/games/${completionId}`, { token: creds[1]!.token });
    expect(res.status).toBe(200);
    const result = (await res.json()) as GameResult;
    expect(result.status).toBe("complete");
    expect(result.chains).toHaveLength(2);
    expect(result.chains[0]!.entries.map((e) => e.kind)).toEqual(["write", "draw", "guess"]);
    expect(result.chains[0]!.ownerName).toBe("Alice");

    const imageUrl = result.chains[0]!.entries[1]!.imageUrl!;
    const image = await api(imageUrl);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/svg+xml");
    expect(await image.text()).toContain("<path");

    const tampered = await api(imageUrl.replace(/sig=[^&]+/, "sig=AAAA"));
    expect(tampered.status).toBe(403);
    const otherImage = await api(imageUrl.replace("/0-1.svg", "/1-1.svg"));
    expect(otherImage.status).toBe(403); // signature is bound to the exact drawing
  });

  it("refuses results to users who did not play", async () => {
    const { completionId } = await playFullGame();
    const outsider = await createRoom("Mallory");

    expect((await api(`/api/games/${completionId}`)).status).toBe(401);
    expect((await api(`/api/games/${completionId}`, { token: outsider.token })).status).toBe(403);
    expect((await api(`/api/games/${crypto.randomUUID()}`, { token: outsider.token })).status).toBe(
      403,
    );
  });
});
