import { SELF } from "cloudflare:test";
import type {
  ClientMessage,
  PlayerCredentials,
  RoomEvent,
  RoomSnapshot,
  Segment,
  ServerMessage,
} from "@dt/protocol";

const BASE = "https://example.com";

export async function api(path: string, init: RequestInit & { token?: string } = {}) {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("content-type", "application/json");
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  return SELF.fetch(`${BASE}${path}`, { ...init, headers });
}

export async function createRoom(name: string, teamCount = 1): Promise<PlayerCredentials> {
  const res = await api("/api/rooms", {
    method: "POST",
    body: JSON.stringify({ name, teamCount }),
  });
  if (res.status !== 201) throw new Error(`create failed: ${res.status} ${await res.text()}`);
  return res.json();
}

export async function joinRoom(code: string, name: string): Promise<PlayerCredentials> {
  const res = await api(`/api/rooms/${code}/join`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  if (res.status !== 201) throw new Error(`join failed: ${res.status} ${await res.text()}`);
  return res.json();
}

export async function ticketFor(creds: PlayerCredentials): Promise<string> {
  const res = await api(`/api/rooms/${creds.code}/ticket`, { method: "POST", token: creds.token });
  if (res.status !== 200) throw new Error(`ticket failed: ${res.status}`);
  return ((await res.json()) as { ticket: string }).ticket;
}

export async function openSocket(code: string, ticket: string): Promise<Response> {
  return SELF.fetch(`${BASE}/api/rooms/${code}/ws?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Upgrade: "websocket" },
  });
}

/** A WebSocket test client that records every server message. */
export class TestClient {
  readonly messages: ServerMessage[] = [];
  private cursor = 0;
  private wake: (() => void) | null = null;
  closed = false;

  private constructor(
    readonly creds: PlayerCredentials,
    readonly ws: WebSocket,
  ) {
    ws.addEventListener("message", (e) => {
      this.messages.push(JSON.parse(e.data as string) as ServerMessage);
      this.wake?.();
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      this.wake?.();
    });
  }

  static async connect(
    creds: PlayerCredentials,
    lastSeq: number | null = null,
    stream: number | null = lastSeq === null ? null : 0,
  ) {
    const res = await openSocket(creds.code, await ticketFor(creds));
    if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status}`);
    res.webSocket.accept();
    const client = new TestClient(creds, res.webSocket);
    client.send({ type: "hello", lastSeq, stream });
    return client;
  }

  send(msg: ClientMessage | Record<string, unknown>) {
    this.ws.send(JSON.stringify(msg));
  }

  /** Waits for the next not-yet-consumed message matching `pred`. */
  async next<T extends ServerMessage>(
    pred: (m: ServerMessage) => m is T,
    timeoutMs?: number,
  ): Promise<T>;
  async next(pred: (m: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  async next(pred: (m: ServerMessage) => boolean, timeoutMs = 3000): Promise<ServerMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = this.cursor; i < this.messages.length; i++) {
        const m = this.messages[i]!;
        if (pred(m)) {
          this.cursor = i + 1;
          return m;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timed out; got ${JSON.stringify(this.messages.slice(this.cursor))}`);
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, remaining);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
    }
  }

  snapshot(): Promise<RoomSnapshot> {
    return this.next(isSnapshot).then((m) => m.snapshot);
  }

  event<K extends RoomEvent["type"]>(type: K): Promise<Extract<RoomEvent, { type: K }>> {
    return this.next(
      (m): m is Extract<ServerMessage, { type: "event" }> =>
        m.type === "event" && m.event.type === type,
    ).then((m) => m.event as Extract<RoomEvent, { type: K }>);
  }

  error(): Promise<Extract<ServerMessage, { type: "error" }>> {
    return this.next((m): m is Extract<ServerMessage, { type: "error" }> => m.type === "error");
  }

  /** All event seqs received so far, in arrival order. */
  eventSeqs(): number[] {
    return this.messages.flatMap((m) => (m.type === "event" ? [m.event.seq] : []));
  }

  lastSeq(): number {
    let seq = 0;
    for (const m of this.messages) {
      if (m.type === "event") seq = Math.max(seq, m.event.seq);
      if (m.type === "sync" && m.mode === "snapshot") seq = Math.max(seq, m.snapshot.seq);
    }
    return seq;
  }

  close() {
    this.ws.close(1000, "bye");
  }
}

export function isSnapshot(
  m: ServerMessage,
): m is Extract<ServerMessage, { type: "sync"; mode: "snapshot" }> {
  return m.type === "sync" && m.mode === "snapshot";
}

export function isDelta(
  m: ServerMessage,
): m is Extract<ServerMessage, { type: "sync"; mode: "delta" }> {
  return m.type === "sync" && m.mode === "delta";
}

export function segment(strokeId: string, points: number[]): Segment {
  return { strokeId, color: "#112233", width: 4, points };
}

/** Creates a room with `names.length` players, all connected and synced. */
export async function setupRoom(names: string[], teamCount = 1) {
  const host = await createRoom(names[0]!, teamCount);
  const creds = [host];
  for (const name of names.slice(1)) creds.push(await joinRoom(host.code, name));
  const clients: TestClient[] = [];
  for (const c of creds) {
    const client = await TestClient.connect(c);
    await client.snapshot();
    clients.push(client);
  }
  return { code: host.code, creds, clients };
}

/** Starts the game and waits until every client got the round-0 snapshot. */
export async function startGame(clients: TestClient[]): Promise<RoomSnapshot[]> {
  clients[0]!.send({ type: "start" });
  return Promise.all(
    clients.map((c) => c.next((m) => isSnapshot(m) && m.snapshot.room.round === 0)),
  ).then((ms) => ms.map((m) => (m as Extract<ServerMessage, { mode: "snapshot" }>).snapshot));
}

/** Everyone completes the current round. Returns the next snapshot per client. */
export async function playRound(
  clients: TestClient[],
  snaps: RoomSnapshot[],
): Promise<RoomSnapshot[]> {
  const round = snaps[0]!.room.round!;
  snaps.forEach((s, i) => {
    const c = clients[i]!;
    if (s.task!.kind === "draw") {
      c.send({
        type: "stroke",
        round,
        batchId: `b-${round}-${i}`,
        segments: [segment(`s-${round}-${i}`, [10, 10, 100 + i, 100])],
      });
      c.send({ type: "submit", round });
    } else {
      c.send({ type: "submit", round, text: `text ${round} by ${i}` });
    }
  });
  const next = await Promise.all(
    clients.map((c) =>
      c.next(
        (m) =>
          isSnapshot(m) &&
          (m.snapshot.room.round === round + 1 || m.snapshot.room.status !== "playing"),
      ),
    ),
  );
  return next.map((m) => (m as Extract<ServerMessage, { mode: "snapshot" }>).snapshot);
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

export type ServerMessageOf<M extends "snapshot" | "delta"> = Extract<
  ServerMessage,
  { type: "sync"; mode: M }
>;
