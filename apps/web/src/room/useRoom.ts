import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ChainDetail,
  ClientMessage,
  PlayerCredentials,
  RoomEvent,
  RoomSnapshot,
  Segment,
  ServerMessage,
} from "@dt/protocol";
import { ApiRequestError, api, socketUrl } from "../api";
import { applyEvent } from "./state";

export type ConnectionStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface PendingBatch {
  batchId: string;
  segments: Segment[];
}

export interface RoomConnection {
  snapshot: RoomSnapshot | null;
  status: ConnectionStatus;
  /** Fatal problem (e.g. invalid credentials); the UI should offer to leave. */
  fatal: string | null;
  lastError: string | null;
  /** Own stroke batches sent but not yet echoed back by the server. */
  pending: PendingBatch[];
  /** Server clock minus local clock, for countdowns. */
  clockOffset: number;
  /** Full chains revealed in the voting / finished phases, by chain id. */
  chains: Record<number, ChainDetail>;
  send(msg: ClientMessage): void;
  sendStrokes(round: number, segments: Segment[]): void;
  clear(round: number): void;
}

const PING_MS = 25_000;
let batchCounter = 0;
const newBatchId = () => `${Date.now().toString(36)}-${(batchCounter++).toString(36)}`;

export function useRoom(creds: PlayerCredentials): RoomConnection {
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [fatal, setFatal] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingBatch[]>([]);
  const [clockOffset, setClockOffset] = useState(0);
  const [chains, setChains] = useState<Record<number, ChainDetail>>({});

  const wsRef = useRef<WebSocket | null>(null);
  const snapRef = useRef<RoomSnapshot | null>(null);
  const syncedRef = useRef(false);
  const bufferRef = useRef<RoomEvent[]>([]);

  const commit = useCallback((snap: RoomSnapshot) => {
    snapRef.current = snap;
    setSnapshot(snap);
  }, []);

  const send = useCallback((msg: ClientMessage) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;

    const requestSync = (ws: WebSocket) => {
      syncedRef.current = false;
      const snap = snapRef.current;
      ws.send(
        JSON.stringify({
          type: "hello",
          lastSeq: snap?.seq ?? null,
          stream: snap?.stream ?? null,
        } satisfies ClientMessage),
      );
    };

    /** Applies buffered events in order; asks for a resync on a gap. */
    const drain = (ws: WebSocket) => {
      let snap = snapRef.current;
      if (!snap) return;
      const events = bufferRef.current.sort((a, b) => a.seq - b.seq);
      bufferRef.current = [];
      for (const e of events) {
        if (e.seq <= snap.seq) continue;
        if (e.seq !== snap.seq + 1) {
          commit(snap);
          requestSync(ws);
          return;
        }
        snap = applyEvent(snap, e);
        if (e.type === "stroke" && e.playerId === snap.you.playerId) {
          setPending((p) => p.filter((b) => b.batchId !== e.batchId));
        }
      }
      commit(snap);
    };

    const onMessage = (ws: WebSocket, msg: ServerMessage) => {
      switch (msg.type) {
        case "sync":
          if (msg.mode === "snapshot") {
            snapRef.current = msg.snapshot;
            setClockOffset(msg.snapshot.serverTime - Date.now());
            setPending([]);
          } else {
            bufferRef.current.push(...msg.events);
          }
          syncedRef.current = true;
          drain(ws);
          break;
        case "event":
          bufferRef.current.push(msg.event);
          if (syncedRef.current) drain(ws);
          break;
        case "chains":
          setChains((prev) => {
            const next = { ...prev };
            for (const c of msg.chains) next[c.chain] = c;
            return next;
          });
          break;
        case "error":
          setLastError(msg.message);
          if (msg.ref) setPending((p) => p.filter((b) => b.batchId !== msg.ref));
          break;
      }
    };

    const connect = async () => {
      setStatus(attempt === 0 ? "connecting" : "reconnecting");
      let ticket: string;
      try {
        ticket = (await api.ticket(creds)).ticket;
      } catch (err) {
        if (err instanceof ApiRequestError && (err.status === 401 || err.status === 404)) {
          setFatal(err.status === 404 ? "部屋が見つかりません" : "この部屋に参加していません");
          setStatus("closed");
          return;
        }
        return scheduleRetry();
      }
      if (disposed) return;
      const ws = new WebSocket(socketUrl(creds.code, ticket));
      wsRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
        setStatus("open");
        requestSync(ws);
        pingTimer = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), PING_MS);
      };
      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        onMessage(ws, JSON.parse(e.data as string) as ServerMessage);
      };
      ws.onclose = (e) => {
        clearInterval(pingTimer);
        if (wsRef.current === ws) wsRef.current = null;
        if (disposed) return;
        if (e.code === 4000) {
          setFatal("別のタブでこの部屋を開いたため切断しました");
          setStatus("closed");
        } else if (e.code === 4004) {
          setFatal("部屋の保存期間が終わりました");
          setStatus("closed");
        } else {
          scheduleRetry();
        }
      };
    };

    const scheduleRetry = () => {
      if (disposed) return;
      setStatus("reconnecting");
      const delay = Math.min(10_000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
      attempt += 1;
      retryTimer = setTimeout(connect, delay);
    };

    // Reconnect immediately when the tab comes back or the network returns.
    const kick = () => {
      if (!wsRef.current && !disposed) {
        clearTimeout(retryTimer);
        void connect();
      }
    };
    addEventListener("online", kick);
    document.addEventListener("visibilitychange", kick);

    void connect();
    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      removeEventListener("online", kick);
      document.removeEventListener("visibilitychange", kick);
      wsRef.current?.close(1000, "leaving");
      wsRef.current = null;
    };
  }, [creds, commit]);

  const sendStrokes = useCallback(
    (round: number, segments: Segment[]) => {
      const batchId = newBatchId();
      setPending((p) => [...p, { batchId, segments }]);
      send({ type: "stroke", round, batchId, segments });
    },
    [send],
  );

  const clear = useCallback(
    (round: number) => {
      setPending([]);
      send({ type: "clear", round, batchId: newBatchId() });
    },
    [send],
  );

  return {
    snapshot,
    status,
    fatal,
    lastError,
    pending,
    clockOffset,
    chains,
    send,
    sendStrokes,
    clear,
  };
}
