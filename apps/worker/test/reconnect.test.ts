import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { roomNamespace } from "../src/config";
import { RoomsRepository } from "../src/db/rooms-repo";
import {
  TestClient,
  isDelta,
  isSnapshot,
  segment,
  setupRoom,
  startGame,
  type ServerMessageOf,
} from "./helpers";

async function stubFor(code: string) {
  const doId = await new RoomsRepository(env.DB).find(code, Date.now());
  const ns = roomNamespace(env);
  return ns.get(ns.idFromString(doId!));
}

/** Two players, both past round 0, now in the first drawing round. */
async function drawingRoom() {
  const room = await setupRoom(["A", "B"]);
  await startGame(room.clients);
  room.clients.forEach((c, i) => c.send({ type: "submit", round: 0, text: `prompt ${i}` }));
  const snaps = await Promise.all(
    room.clients.map((c) =>
      c
        .next((m): m is ServerMessageOf<"snapshot"> => isSnapshot(m) && m.snapshot.room.round === 1)
        .then((m) => m.snapshot),
    ),
  );
  return { ...room, snaps };
}

describe("reconnect", () => {
  it("returns only the missed events as a delta", async () => {
    const { clients, creds, snaps } = await drawingRoom();
    const [a, b] = clients as [TestClient, TestClient];
    const lastSeq = b.lastSeq();
    b.close();
    await a.event("presence");

    for (let i = 0; i < 3; i++) {
      a.send({
        type: "stroke",
        round: 1,
        batchId: `b${i}`,
        segments: [segment(`s${i}`, [i, i, i + 10, i + 10])],
      });
      await a.event("stroke");
    }

    const b2 = await TestClient.connect(creds[1]!, lastSeq);
    const delta = await b2.next(isDelta);
    expect(delta.fromSeq).toBe(lastSeq);
    const strokes = delta.events.filter((e) => e.type === "stroke");
    expect(strokes.map((e) => e.batchId)).toEqual(["b0", "b1", "b2"]);
    expect(strokes.every((e) => e.type === "stroke" && e.chain === snaps[0]!.task!.chain)).toBe(
      true,
    );
    // Contiguous, increasing sequence numbers starting right after lastSeq.
    delta.events.forEach((e, i) => expect(e.seq).toBe(lastSeq + 1 + i));
  });

  it("falls back to a snapshot when the gap crosses a round boundary", async () => {
    const room = await setupRoom(["A", "B"]);
    const [a, b] = room.clients as [TestClient, TestClient];
    await startGame(room.clients);
    b.send({ type: "submit", round: 0, text: "a cat on the moon" });
    await b.event("submitted");
    const lastSeq = b.lastSeq();
    b.close();

    a.send({ type: "submit", round: 0, text: "a dog" });
    await a.next((m) => isSnapshot(m) && m.snapshot.room.round === 1);

    const b2 = await TestClient.connect(room.creds[1]!, lastSeq);
    const snap = await b2.snapshot();
    expect(snap.room.round).toBe(1);
    expect(snap.task?.kind).toBe("draw");
    expect(snap.task?.prompt).toEqual({ kind: "text", text: "a dog" });
    expect(snap.seq).toBeGreaterThan(lastSeq);
  });

  it("returns a snapshot for fresh, unknown or pruned positions", async () => {
    const { code, clients, creds } = await drawingRoom();
    clients[0]!.send({
      type: "stroke",
      round: 1,
      batchId: "x",
      segments: [segment("s", [5, 5, 6, 6])],
    });
    await clients[1]!.event("stroke");

    const fresh = await TestClient.connect(creds[1]!, null);
    expect((await fresh.snapshot()).canvases.some((c) => c.segments.length === 1)).toBe(true);

    const future = await TestClient.connect(creds[1]!, 999_999);
    expect((await future.snapshot()).room.round).toBe(1);

    // Simulate history pruning: the delta is no longer available.
    await runInDurableObject(await stubFor(code), (_i, state) => {
      state.storage.sql.exec("DELETE FROM stream_events WHERE seq <= 5");
    });
    const pruned = await TestClient.connect(creds[1]!, 2);
    const snap = await pruned.snapshot();
    expect(snap.canvases.flatMap((c) => c.segments)).toHaveLength(1);
  });

  it("restores the game state after the Durable Object is evicted", async () => {
    const { code, clients, creds, snaps } = await drawingRoom();
    clients[0]!.send({
      type: "stroke",
      round: 1,
      batchId: "before",
      segments: [segment("s", [1, 1, 50, 50])],
    });
    await clients[1]!.event("stroke");

    // Drop all in-memory state and connections.
    await evictDurableObject(await stubFor(code), { webSockets: "close" });

    const a2 = await TestClient.connect(creds[0]!, clients[0]!.lastSeq());
    const restored = await a2.next(
      (m): m is ServerMessageOf<"snapshot"> | ServerMessageOf<"delta"> => m.type === "sync",
    );
    const b2 = await TestClient.connect(creds[1]!, null);
    const snap = await b2.snapshot();
    expect(snap.room.status).toBe("playing");
    expect(snap.room.round).toBe(1);
    expect(snap.task).toEqual(snaps[1]!.task);
    const aCanvas = snap.canvases.find((c) => c.playerId === creds[0]!.playerId)!;
    expect(aCanvas.segments).toEqual([segment("s", [1, 1, 50, 50])]);
    expect(restored.type).toBe("sync");

    // The game continues with monotonically increasing seq after the restart.
    a2.send({
      type: "stroke",
      round: 1,
      batchId: "after",
      segments: [segment("t", [2, 2, 3, 3])],
    });
    const e = await b2.event("stroke");
    expect(e.seq).toBeGreaterThan(snap.seq);
  });

  it("keeps delivering to hibernated WebSockets", async () => {
    const { code, clients } = await drawingRoom();
    const [a, b] = clients as [TestClient, TestClient];
    await evictDurableObject(await stubFor(code), { webSockets: "hibernate" });
    a.send({
      type: "stroke",
      round: 1,
      batchId: "wake",
      segments: [segment("w", [9, 9, 10, 10])],
    });
    const e = await b.event("stroke");
    expect(e.batchId).toBe("wake");
    expect(e.playerId).toBe(a.creds.playerId);
  });
});
