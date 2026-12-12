import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { GameResult, RoomSnapshot, ServerMessage } from "@dt/protocol";
import { roomNamespace } from "../src/config";
import { RoomsRepository } from "../src/db/rooms-repo";
import type { RoomDO } from "../src/room/room-do";
import {
  TestClient,
  api,
  isDelta,
  isSnapshot,
  playRound,
  segment,
  setupRoom,
  startGame,
  waitFor,
} from "./helpers";

async function stubFor(code: string) {
  const doId = await new RoomsRepository(env.DB).find(code, Date.now());
  const ns = roomNamespace(env);
  return ns.get(ns.idFromString(doId!));
}

/** Fresh snapshot for a client (asks the server again). */
async function resync(client: TestClient): Promise<RoomSnapshot> {
  client.send({ type: "hello", lastSeq: null, stream: null });
  return client.snapshot();
}

const teamsOf = (snap: RoomSnapshot) => snap.players.map((p) => p.team);

/** 4 players in 2 teams: Alice & Carol = team 0, Bob & Dave = team 1. */
const twoTeams = () => setupRoom(["Alice", "Bob", "Carol", "Dave"], 2);

async function playToVoting(clients: TestClient[]) {
  let snaps = await startGame(clients);
  while (snaps[0]!.room.status === "playing") snaps = await playRound(clients, snaps);
  return snaps;
}

describe("team assignment", () => {
  it("puts each joiner in the team with the fewest players", async () => {
    const { clients } = await setupRoom(["A", "B", "C", "D", "E", "F", "G"], 3);
    const snap = await resync(clients[0]!);
    expect(snap.room.teamCount).toBe(3);
    expect(teamsOf(snap)).toEqual([0, 1, 2, 0, 1, 2, 0]);
    expect(snap.teams.map((t) => t.size)).toEqual([3, 2, 2]);
    expect(snap.you.team).toBe(0);
  });

  it("lets only the host change the team count, re-dealing everyone in join order", async () => {
    const { clients } = await twoTeams();
    clients[1]!.send({ type: "set_teams", teamCount: 4 });
    expect((await clients[1]!.error()).code).toBe("forbidden");

    clients[0]!.send({ type: "set_teams", teamCount: 4 });
    const snaps = await Promise.all(
      clients.map((c) => c.next((m) => isSnapshot(m) && m.snapshot.room.teamCount === 4)),
    );
    for (const m of snaps)
      expect(teamsOf((m as { snapshot: RoomSnapshot }).snapshot)).toEqual([0, 1, 2, 3]);

    // 4 teams of 1 cannot start: every team needs 2 players.
    clients[0]!.send({ type: "start" });
    expect((await clients[0]!.error()).code).toBe("invalid_state");

    clients[0]!.send({ type: "set_teams", teamCount: 1 });
    const solo = await clients[2]!.next((m) => isSnapshot(m) && m.snapshot.room.teamCount === 1);
    expect(teamsOf((solo as { snapshot: RoomSnapshot }).snapshot)).toEqual([0, 0, 0, 0]);
  });
});

describe("rename", () => {
  it("lets players change their own name in the lobby only", async () => {
    const { clients, creds } = await twoTeams();
    clients[0]!.send({ type: "rename", name: "  司会  " });
    const events = await Promise.all(clients.map((c) => c.event("player_renamed")));
    for (const e of events) expect(e).toMatchObject({ playerId: creds[0]!.playerId, name: "司会" });
    expect((await resync(clients[3]!)).players[0]!.name).toBe("司会");

    clients[1]!.send({ type: "rename", name: " " });
    expect((await clients[1]!.error()).code).toBe("bad_request");

    await startGame(clients);
    clients[1]!.send({ type: "rename", name: "Bobby" });
    expect((await clients[1]!.error()).code).toBe("invalid_state");
  });
});

describe("team streams", () => {
  it("streams drawings only to the drawer's team, with gapless seq per stream", async () => {
    const { clients, creds } = await twoTeams();
    let snaps = await startGame(clients);
    // Chains rotate inside the team only.
    expect(snaps.map((s) => s.task!.chain)).toEqual([0, 1, 2, 3]);
    snaps = await playRound(clients, snaps);
    expect(snaps.map((s) => s.task!.chain)).toEqual([2, 3, 0, 1]);
    expect(snaps.map((s) => s.stream)).toEqual([0, 1, 0, 1]);
    // Each team only sees its own live canvases.
    expect(snaps[0]!.canvases.map((c) => c.playerId)).toEqual([
      creds[0]!.playerId,
      creds[2]!.playerId,
    ]);
    expect(snaps[1]!.canvases.map((c) => c.playerId)).toEqual([
      creds[1]!.playerId,
      creds[3]!.playerId,
    ]);

    const before = clients.map((c) => c.messages.length);
    clients[0]!.send({
      type: "stroke",
      round: 1,
      batchId: "a1",
      segments: [segment("s1", [1, 1, 50, 50])],
    });
    await clients[2]!.event("stroke");
    clients[1]!.send({ type: "submit", round: 1 });
    await Promise.all(clients.map((c) => c.event("submitted")));

    const newEvents = (i: number) =>
      clients[i]!.messages.slice(before[i]).flatMap((m) => (m.type === "event" ? [m.event] : []));
    // Team 1 never receives team 0's strokes.
    expect(newEvents(1).map((e) => e.type)).toEqual(["submitted"]);
    expect(newEvents(3).map((e) => e.type)).toEqual(["submitted"]);
    expect(newEvents(0).map((e) => e.type)).toEqual(["stroke", "submitted"]);
    // Every stream is gapless from the viewer's snapshot seq.
    for (const i of [0, 1, 2, 3]) {
      expect(newEvents(i).map((e) => e.seq)).toEqual(
        newEvents(i).map((_, k) => snaps[i]!.seq + 1 + k),
      );
    }

    // A reconnect of team 1 gets its own stream's delta; a wrong stream gets a snapshot.
    const bob = await TestClient.connect(creds[1]!, snaps[1]!.seq, 1);
    const delta = await bob.next(isDelta);
    const types = delta.events.map((e) => e.type);
    expect(types).toContain("submitted");
    expect(types).not.toContain("stroke");
    const wrong = await TestClient.connect(creds[1]!, snaps[1]!.seq, 0);
    expect((await wrong.snapshot()).stream).toBe(1);
  });
});

describe("voting", () => {
  it("judges other teams' chains, then ranks the teams", async () => {
    const { clients, creds } = await twoTeams();
    const snaps = await playToVoting(clients);
    expect(snaps[0]!.room.status).toBe("voting");
    expect(snaps[0]!.room.deadline).not.toBeNull();
    expect(snaps[0]!.chains!.map((c) => [c.chain, c.team])).toEqual([
      [0, 0],
      [1, 1],
      [2, 0],
      [3, 1],
    ]);
    expect(snaps[0]!.chains![0]!.first).toBe("text 0 by 0");

    const [alice, bob, carol, dave] = clients as [TestClient, TestClient, TestClient, TestClient];
    // Own team's chains cannot be judged.
    alice.send({ type: "vote", chain: 2, success: true });
    expect((await alice.error()).code).toBe("own_team");

    // Full chains are revealed on request.
    alice.send({ type: "view_chains", chains: [1] });
    const detail = await alice.next(
      (m): m is Extract<ServerMessage, { type: "chains" }> => m.type === "chains",
    );
    expect(detail.chains[0]!.entries.map((e) => e.kind)).toEqual(["write", "draw", "guess"]);
    expect(detail.chains[0]!.entries[1]!.segments).toHaveLength(1);

    // Team 0 judges team 1: chain 1 yes/yes, chain 3 no/yes -> 3/4 = 75.
    // Team 1 judges team 0: chain 0 no/no, chain 2 yes/no -> 1/4 = 25.
    alice.send({ type: "vote", chain: 1, success: false });
    alice.send({ type: "vote", chain: 1, success: true }); // changed mind
    alice.send({ type: "vote", chain: 3, success: false });
    await bob.event("voted");
    carol.send({ type: "vote", chain: 1, success: true });
    carol.send({ type: "vote", chain: 3, success: true });
    bob.send({ type: "vote", chain: 0, success: false });
    bob.send({ type: "vote", chain: 2, success: true });
    dave.send({ type: "vote", chain: 0, success: false });
    dave.send({ type: "vote", chain: 2, success: false });

    const final = await alice.next((m) => isSnapshot(m) && m.snapshot.room.status === "finished");
    const snap = (final as { snapshot: RoomSnapshot }).snapshot;
    expect(snap.teams).toEqual([
      { team: 0, size: 2, score: 25, rank: 2 },
      { team: 1, size: 2, score: 75, rank: 1 },
    ]);
    expect(snap.myVotes).toEqual([
      { chain: 1, success: true },
      { chain: 3, success: false },
    ]);

    // Archived with teams and judgments, visible through the results API.
    const completionId = snap.room.completionId!;
    await waitFor(async () =>
      alice.messages.some(
        (m) => m.type === "event" && m.event.type === "archive" && m.event.status === "complete",
      ),
    );
    const res = await api(`/api/games/${completionId}`, { token: creds[3]!.token });
    const result = (await res.json()) as GameResult;
    expect(result.teamCount).toBe(2);
    expect(result.teams).toEqual([
      { team: 0, score: 25, rank: 2 },
      { team: 1, score: 75, rank: 1 },
    ]);
    expect(result.players.map((p) => p.team)).toEqual([0, 1, 0, 1]);
    expect(result.chains.map((c) => [c.team, c.judgments])).toEqual([
      [0, { yes: 0, total: 2 }],
      [1, { yes: 2, total: 2 }],
      [0, { yes: 1, total: 2 }],
      [1, { yes: 1, total: 2 }],
    ]);
  });

  it("rejects votes outside the voting phase and closes voting on the deadline", async () => {
    const { code, clients } = await twoTeams();
    const snaps = await startGame(clients);
    clients[0]!.send({ type: "vote", chain: 1, success: true });
    expect((await clients[0]!.error()).code).toBe("invalid_state");
    clients[0]!.send({ type: "view_chains", chains: [1] });
    expect((await clients[0]!.error()).code).toBe("invalid_state");

    let s = snaps;
    while (s[0]!.room.status === "playing") s = await playRound(clients, s);
    clients[1]!.send({ type: "vote", chain: 0, success: true });

    const stub = await stubFor(code);
    await runInDurableObject(stub, (instance: RoomDO) => {
      (instance as unknown as { state: { deadline: number } }).state.deadline = Date.now() - 1;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const final = await clients[0]!.next(
      (m) => isSnapshot(m) && m.snapshot.room.status === "finished",
    );
    // Only judged chains count: chain 0 got 1/1, nothing else was judged.
    expect((final as { snapshot: RoomSnapshot }).snapshot.teams.map((t) => t.score)).toEqual([
      100, 0,
    ]);
  });

  it("skips voting in single-team games", async () => {
    const { clients } = await setupRoom(["A", "B"]);
    let snaps = await startGame(clients);
    while (snaps[0]!.room.status === "playing") snaps = await playRound(clients, snaps);
    expect(snaps[0]!.room.status).toBe("finished");
    expect(snaps[0]!.teams).toEqual([{ team: 0, size: 2, score: null, rank: null }]);
  });
});
