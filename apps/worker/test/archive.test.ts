import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  archiveCompletion,
  drawingKey,
  handleQueue,
  retryDelaySeconds,
  type ArchiveDeps,
} from "../src/archive/consumer";
import type { CompletionMessage, CompletionPayload } from "../src/archive/types";
import { sha256Hex } from "../src/crypto";
import { GamesRepository } from "../src/db/games-repo";
import type { GameResult } from "@dt/protocol";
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
    doId: "a".repeat(64),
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
    bucket: env.ARCHIVE,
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
  const objects = await env.ARCHIVE.list({ prefix: `games/${completionId}/` });
  return {
    games: await q("SELECT COUNT(*) AS n FROM games WHERE completion_id = ?"),
    players: await q("SELECT COUNT(*) AS n FROM game_players WHERE completion_id = ?"),
    entries: await q("SELECT COUNT(*) AS n FROM game_entries WHERE completion_id = ?"),
    objects: objects.objects.length,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("archive consumer", () => {
  it("does not duplicate data when the same message is redelivered", async () => {
    const { msg, payload } = await fixture();
    const { deps } = fakeDeps(payload);

    for (let delivery = 0; delivery < 3; delivery++) {
      const batch = createMessageBatch("drawing-telephone-completions-dev", [
        { id: `m-${delivery}`, timestamp: new Date(), attempts: 1, body: msg },
      ]);
      const ctx = createExecutionContext();
      await handleQueue(batch, env, deps);
      const result = await getQueueResult(batch, ctx);
      expect(result.explicitAcks).toEqual([`m-${delivery}`]);
      expect(result.retryMessages).toEqual([]);
    }

    expect(await counts(msg.completionId)).toEqual({
      games: 1,
      players: 2,
      entries: 6,
      objects: 3, // 2 drawings + archive.json
    });
    const game = await new GamesRepository(env.DB).get(msg.completionId);
    expect(game?.status).toBe("complete");
    expect(game?.attempts).toBe(1); // later deliveries short-circuit
  });

  it("recovers after an R2 write failure", async () => {
    const { msg, payload } = await fixture();
    let failures = 1;
    const flaky: ArchiveDeps["bucket"] = {
      put: async (...args: Parameters<R2Bucket["put"]>) => {
        if (failures-- > 0) throw new Error("R2 unavailable");
        return env.ARCHIVE.put(...args);
      },
    };
    const { deps, notified } = fakeDeps(payload, { bucket: flaky });
    const games = new GamesRepository(env.DB);

    await expect(archiveCompletion(msg, deps)).rejects.toThrow("R2 unavailable");
    const failed = await games.get(msg.completionId);
    expect(failed?.status).toBe("failed");
    expect(failed?.last_error).toBe("R2 unavailable");
    expect(notified.at(-1)?.status).toBe("failed");

    expect(await archiveCompletion(msg, deps)).toBe("archived");
    const done = await games.get(msg.completionId);
    expect(done?.status).toBe("complete");
    expect(done?.attempts).toBe(2);
    expect(done?.last_error).toBeNull();
    expect(notified.at(-1)?.status).toBe("complete");
    expect(await counts(msg.completionId)).toMatchObject({ games: 1, entries: 6, objects: 3 });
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

  it("asks the queue to retry failures with backoff and drops invalid messages", async () => {
    const { msg, payload } = await fixture();
    const { deps } = fakeDeps(payload, {
      loadPayload: async () => {
        throw new Error("room unreachable");
      },
    });
    const batch = createMessageBatch<unknown>("drawing-telephone-completions-dev", [
      { id: "ok", timestamp: new Date(), attempts: 3, body: msg },
      { id: "bad", timestamp: new Date(), attempts: 1, body: { completionId: "nope" } },
    ]);
    const ctx = createExecutionContext();
    await handleQueue(batch, env, deps);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["ok"]);
    expect(result.explicitAcks).toEqual(["bad"]);
    expect((await new GamesRepository(env.DB).get(msg.completionId))?.status).toBe("failed");
    // Exponential backoff, capped at 5 minutes.
    expect([1, 2, 3, 4, 10].map(retryDelaySeconds)).toEqual([5, 10, 20, 40, 300]);
  });
});

describe("full game: queue -> D1/R2 -> results", () => {
  async function playFullGame() {
    const room = await setupRoom(["Alice", "Bob"]);
    let snaps = await startGame(room.clients);
    while (snaps[0]!.room.status === "playing") snaps = await playRound(room.clients, snaps);
    const completionId = snaps[0]!.room.completionId!;
    // The real queue consumer runs in the test runtime and reports back to the room.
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
      objects: 3,
    });
    const svg = await env.ARCHIVE.get(drawingKey(completionId, 0, 1));
    expect(svg?.httpMetadata?.contentType).toBe("image/svg+xml");
    expect(await svg!.text()).toContain("<path");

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
