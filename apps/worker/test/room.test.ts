import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LIMITS } from "@dt/protocol";
import { roomNamespace } from "../src/config";
import { RoomsRepository } from "../src/db/rooms-repo";
import type { RoomDO } from "../src/room/room-do";
import type { TestClient } from "./helpers";
import {
  api,
  createRoom,
  isSnapshot,
  joinRoom,
  openSocket,
  segment,
  setupRoom,
  startGame,
  ticketFor,
} from "./helpers";

async function stubFor(code: string) {
  const doId = await new RoomsRepository(env.DB).find(code, Date.now());
  const ns = roomNamespace(env);
  return ns.get(ns.idFromString(doId!));
}

describe("rooms and authentication", () => {
  it("creates a room with a public code that differs from the DO id", async () => {
    const host = await createRoom("Alice");
    expect(host.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    const doId = await new RoomsRepository(env.DB).find(host.code, Date.now());
    expect(doId).toMatch(/^[0-9a-f]{64}$/);
    expect(doId).not.toContain(host.code);
  });

  it("validates HTTP input with the shared schema", async () => {
    const empty = await api("/api/rooms", { method: "POST", body: JSON.stringify({ name: "  " }) });
    expect(empty.status).toBe(400);
    const long = await api("/api/rooms", {
      method: "POST",
      body: JSON.stringify({ name: "x".repeat(LIMITS.nameMaxLength + 1) }),
    });
    expect(long.status).toBe(400);
    const unknown = await api("/api/rooms/ZZZZZZ/join", {
      method: "POST",
      body: JSON.stringify({ name: "Bob" }),
    });
    expect(unknown.status).toBe(404);
  });

  it("rejects WebSocket connections without a valid, single-use ticket", async () => {
    const host = await createRoom("Alice");
    expect((await openSocket(host.code, "forged.ticket")).status).toBe(401);

    const badToken = await api(`/api/rooms/${host.code}/ticket`, {
      method: "POST",
      token: "x".repeat(43),
    });
    expect(badToken.status).toBe(401);

    const ticket = await ticketFor(host);
    const first = await openSocket(host.code, ticket);
    expect(first.status).toBe(101);
    first.webSocket!.accept();
    expect((await openSocket(host.code, ticket)).status).toBe(401); // replay
    first.webSocket!.close();
  });

  it("does not accept a ticket from another room", async () => {
    const a = await createRoom("Alice");
    const b = await createRoom("Bob");
    const ticketA = await ticketFor(a);
    expect((await openSocket(b.code, ticketA)).status).toBe(401);
    // A token is only valid in the room that issued it.
    const res = await api(`/api/rooms/${b.code}/ticket`, { method: "POST", token: a.token });
    expect(res.status).toBe(401);
  });

  it("refuses joins once the game started or the room is full", async () => {
    const { code, clients } = await setupRoom(["A", "B"]);
    await startGame(clients);
    const late = await api(`/api/rooms/${code}/join`, {
      method: "POST",
      body: JSON.stringify({ name: "Late" }),
    });
    expect(late.status).toBe(409);

    const host = await createRoom("H");
    for (let i = 1; i < LIMITS.maxPlayersPerTeam; i++) await joinRoom(host.code, `P${i}`);
    const full = await api(`/api/rooms/${host.code}/join`, {
      method: "POST",
      body: JSON.stringify({ name: "Extra" }),
    });
    expect(full.status).toBe(409);
  });
});

describe("broadcast and isolation", () => {
  it("delivers events to everyone in the room and nobody outside it", async () => {
    const room1 = await setupRoom(["A1", "B1"]);
    const room2 = await setupRoom(["A2", "B2"]);

    await joinRoom(room1.code, "C1");
    for (const c of room1.clients) {
      const joined = await c.event("player_joined");
      expect(joined.player.name).toBe("C1");
    }
    await new Promise((r) => setTimeout(r, 100));
    for (const c of room2.clients) {
      const names = c.messages.flatMap((m) =>
        m.type === "event" && m.event.type === "player_joined" ? [m.event.player.name] : [],
      );
      expect(names).not.toContain("C1");
    }

    const snap1 = await startGame(room1.clients);
    expect(snap1[0]!.players).toHaveLength(3);
    room2.clients[0]!.send({ type: "hello", lastSeq: null, stream: null });
    const snap2 = await room2.clients[0]!.snapshot();
    expect(snap2.room.status).toBe("lobby");
    expect(snap2.players.map((p) => p.name)).toEqual(["A2", "B2"]);
  });

  it("broadcasts stroke batches with server-assigned seq to all participants", async () => {
    const { clients } = await setupRoom(["A", "B", "C"]);
    await startGame(clients);
    clients.forEach((c, i) => c.send({ type: "submit", round: 0, text: `prompt ${i}` }));
    const snaps = await Promise.all(
      clients.map((c) => c.next((m) => isSnapshot(m) && m.snapshot.room.round === 1)),
    ).then((ms) => ms.map((m) => (m as Extract<typeof m, { mode: "snapshot" }>).snapshot));
    expect(snaps[0]!.task?.kind).toBe("draw");
    expect(snaps[0]!.task?.prompt).toEqual({ kind: "text", text: expect.any(String) });

    clients[1]!.send({
      type: "stroke",
      round: 1,
      batchId: "batch-1",
      segments: [segment("s1", [1, 2, 3, 4])],
    });
    for (const c of clients) {
      const e = await c.event("stroke");
      expect(e.playerId).toBe(snaps[1]!.you.playerId);
      expect(e.batchId).toBe("batch-1");
      expect(e.chain).toBe(snaps[1]!.task!.chain);
    }
  });
});

describe("server-side turn validation", () => {
  it("only lets the host start, and only with enough players", async () => {
    const { clients } = await setupRoom(["A"]);
    clients[0]!.send({ type: "start" });
    expect((await clients[0]!.error()).code).toBe("invalid_state");

    const room = await setupRoom(["A", "B"]);
    room.clients[1]!.send({ type: "start" });
    expect((await room.clients[1]!.error()).code).toBe("forbidden");
  });

  it("rejects invalid turn submissions and keeps seq strictly increasing", async () => {
    const { clients } = await setupRoom(["A", "B"]);
    const [a, b] = clients as [TestClient, TestClient];
    await startGame(clients);

    a.send({ type: "submit", round: 5, text: "future" });
    expect((await a.error()).code).toBe("wrong_round");

    a.send({ type: "submit", round: 0 });
    expect((await a.error()).code).toBe("bad_request"); // text required

    a.send({ type: "stroke", round: 0, batchId: "x", segments: [segment("s", [0, 0, 1, 1])] });
    expect((await a.error()).code).toBe("not_your_turn"); // not a drawing round

    a.send({ type: "submit", round: 0, text: "a cat" });
    await a.event("submitted");
    a.send({ type: "submit", round: 0, text: "again" });
    expect((await a.error()).code).toBe("already_submitted");

    a.send({ type: "nope" });
    expect((await a.error()).code).toBe("bad_request");
    a.send({
      type: "stroke",
      round: 0,
      batchId: "oob",
      segments: [segment("s", [0, 0, LIMITS.canvasWidth + 1, 0])],
    });
    const oob = await a.error();
    expect(oob.code).toBe("bad_request");
    expect(oob.ref).toBe("oob");

    a.ws.send("x".repeat(LIMITS.maxMessageBytes + 1));
    expect((await a.error()).code).toBe("too_large");

    b.send({ type: "submit", round: 0, text: "a dog" });
    await b.next((m) => isSnapshot(m) && m.snapshot.room.round === 1);

    // A late submission for the finished round is refused.
    b.send({ type: "submit", round: 0, text: "late" });
    expect((await b.error()).code).toBe("wrong_round");

    for (const c of clients) {
      const seqs = c.eventSeqs();
      expect(seqs.length).toBeGreaterThan(3);
      for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!);
    }
  });

  it("rate limits a connection that floods the server", async () => {
    const { clients } = await setupRoom(["A", "B"]);
    const a = clients[0]!;
    for (let i = 0; i < LIMITS.rateBurst + 20; i++)
      a.send({ type: "hello", lastSeq: 0, stream: 0 });
    expect((await a.error()).code).toBe("rate_limited");
  });

  it("ends a round on the deadline and keeps partial drawings", async () => {
    const { code, clients } = await setupRoom(["A", "B"]);
    await startGame(clients);
    const stub = await stubFor(code);

    // Move the round deadline into the past, then fire the alarm.
    await runInDurableObject(stub, (instance: RoomDO) => {
      (instance as unknown as { state: { deadline: number } }).state.deadline = Date.now() - 1;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const snap = await clients[0]!.next((m) => isSnapshot(m) && m.snapshot.room.round === 1);
    expect(isSnapshot(snap) && snap.snapshot.task?.prompt).toEqual({ kind: "text", text: null });
  });
});
