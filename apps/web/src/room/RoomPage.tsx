import { useEffect, useMemo, useState } from "react";
import { LIMITS, type PlayerCredentials, type RoomSnapshot, type Segment } from "@dt/protocol";
import {
  ApiRequestError,
  api,
  forgetCredentials,
  loadCredentials,
  loadName,
  rememberGame,
  saveCredentials,
  saveName,
} from "../api";
import { DrawingCanvas } from "../canvas/DrawingCanvas";
import { DrawingView } from "../canvas/DrawingView";
import { navigate } from "../router";
import { useRoom, type RoomConnection } from "./useRoom";

export function RoomPage({ code }: { code: string }) {
  const [creds, setCreds] = useState<PlayerCredentials | null>(() => loadCredentials(code));
  if (!creds) return <JoinForm code={code} onJoined={setCreds} />;
  return <Room key={creds.token} creds={creds} />;
}

function JoinForm({ code, onJoined }: { code: string; onJoined(c: PlayerCredentials): void }) {
  const [name, setName] = useState(loadName);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const creds = await api.joinRoom(code, name);
      saveName(name);
      saveCredentials(creds);
      onJoined(creds);
    } catch (err) {
      setError(
        err instanceof ApiRequestError && err.code === "game_started"
          ? "ゲームはもう始まっています"
          : err instanceof ApiRequestError && err.code === "room_full"
            ? "部屋が満員です"
            : err instanceof ApiRequestError && err.status === 404
              ? "部屋が見つかりません"
              : "参加できませんでした",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={submit}>
      <h2>部屋 {code} に参加</h2>
      <label>
        名前
        <input
          value={name}
          maxLength={LIMITS.nameMaxLength}
          onChange={(e) => setName(e.target.value)}
          required
          autoFocus
        />
      </label>
      <button type="submit" disabled={busy || !name.trim()}>
        参加する
      </button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

function Room({ creds }: { creds: PlayerCredentials }) {
  const conn = useRoom(creds);
  const { snapshot, status, fatal } = conn;

  // Remember finished games so their results can be reopened later.
  const completionId = snapshot?.room.status === "finished" ? snapshot.room.completionId : null;
  useEffect(() => {
    if (completionId) {
      rememberGame({ completionId, code: creds.code, token: creds.token, finishedAt: Date.now() });
    }
  }, [completionId, creds]);

  if (fatal) {
    return (
      <div className="card">
        <p className="error">{fatal}</p>
        <button
          onClick={() => {
            forgetCredentials(creds.code);
            navigate("/");
          }}
        >
          トップへ戻る
        </button>
      </div>
    );
  }
  if (!snapshot) return <p className="muted">接続中…</p>;

  return (
    <div className="room">
      <header className="room-header">
        <span>
          部屋コード <strong className="code">{snapshot.room.code}</strong>
        </span>
        <ConnectionBadge status={status} />
      </header>
      {conn.lastError && <p className="error small">{conn.lastError}</p>}
      <PlayerList snapshot={snapshot} />
      {snapshot.room.status === "lobby" && <Lobby conn={conn} snapshot={snapshot} />}
      {snapshot.room.status === "playing" && <Round conn={conn} snapshot={snapshot} />}
      {snapshot.room.status === "finished" && <Finished snapshot={snapshot} />}
    </div>
  );
}

function ConnectionBadge({ status }: { status: RoomConnection["status"] }) {
  const label = {
    connecting: "接続中",
    open: "接続済み",
    reconnecting: "再接続中…",
    closed: "切断",
  }[status];
  return <span className={`badge badge-${status}`}>{label}</span>;
}

function PlayerList({ snapshot }: { snapshot: RoomSnapshot }) {
  const playing = snapshot.room.status === "playing";
  return (
    <ul className="players">
      {snapshot.players.map((p) => (
        <li key={p.id} className={p.connected ? "" : "offline"}>
          {p.name}
          {p.id === snapshot.room.hostId && " 👑"}
          {p.id === snapshot.you.playerId && "（あなた）"}
          {playing && (p.submitted ? " ✅" : " ✏️")}
        </li>
      ))}
    </ul>
  );
}

function Lobby({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const isHost = snapshot.you.playerId === snapshot.room.hostId;
  const enough = snapshot.players.length >= LIMITS.minPlayers;
  const link = `${location.origin}/r/${snapshot.room.code}`;
  return (
    <div className="card">
      <p>
        友だちに部屋コードかリンクを送ってください：
        <br />
        <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
      </p>
      {isHost ? (
        <button onClick={() => conn.send({ type: "start" })} disabled={!enough}>
          {enough ? "ゲーム開始" : `あと${LIMITS.minPlayers - snapshot.players.length}人必要です`}
        </button>
      ) : (
        <p className="muted">ホストの開始を待っています…</p>
      )}
    </div>
  );
}

function useCountdown(deadline: number | null, offset: number): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);
  if (deadline === null) return null;
  return Math.max(0, Math.ceil((deadline - (now + offset)) / 1000));
}

function Round({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const task = snapshot.task;
  const round = snapshot.room.round!;
  const remaining = useCountdown(snapshot.room.deadline, conn.clockOffset);
  const title = {
    write: "お題を書こう",
    draw: "お題を絵にしよう",
    guess: "この絵は何？",
  }[snapshot.room.roundKind!];

  return (
    <div className="card">
      <div className="round-header">
        <h2>
          ラウンド {round + 1}/{snapshot.room.roundCount}：{title}
        </h2>
        {remaining !== null && <span className="timer">{remaining}秒</span>}
      </div>
      {task?.prompt?.kind === "text" && (
        <p className="prompt">お題：「{task.prompt.text ?? "（時間切れで空白）"}」</p>
      )}
      {task?.prompt?.kind === "drawing" && (
        <div className="prompt-drawing">
          <DrawingView segments={task.prompt.segments} label="前の人の絵" />
        </div>
      )}
      {task && task.kind === "draw" ? (
        <DrawTurn conn={conn} snapshot={snapshot} />
      ) : (
        task && (
          <TextTurn
            key={round}
            conn={conn}
            round={round}
            submitted={task.submitted}
            text={task.text}
          />
        )
      )}
      {task?.submitted && <p className="muted">提出しました。ほかの人を待っています…</p>}
      {snapshot.room.roundKind === "draw" && <LiveCanvases snapshot={snapshot} />}
    </div>
  );
}

function TextTurn(props: {
  conn: RoomConnection;
  round: number;
  submitted: boolean;
  text: string | null;
}) {
  const [text, setText] = useState(props.text ?? "");
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (text.trim()) props.conn.send({ type: "submit", round: props.round, text: text.trim() });
  };
  return (
    <form onSubmit={submit} className="row">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={LIMITS.textMaxLength}
        disabled={props.submitted}
        placeholder={props.round === 0 ? "例：月でお餅をつくうさぎ" : "答えを入力"}
        autoFocus
      />
      <button type="submit" disabled={props.submitted || !text.trim()}>
        提出
      </button>
    </form>
  );
}

function DrawTurn({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const task = snapshot.task!;
  const committed = snapshot.canvases.find((c) => c.chain === task.chain)?.segments;
  const segments = useMemo<Segment[]>(
    () => [...(committed ?? []), ...conn.pending.flatMap((b) => b.segments)],
    [committed, conn.pending],
  );
  const round = task.round;
  return (
    <>
      <DrawingCanvas
        segments={segments}
        disabled={task.submitted || conn.status !== "open"}
        onBatch={(segs) => conn.sendStrokes(round, segs)}
        onClear={() => conn.clear(round)}
      />
      <button
        onClick={() => conn.send({ type: "submit", round })}
        disabled={task.submitted || conn.status !== "open"}
      >
        描けた！
      </button>
    </>
  );
}

function LiveCanvases({ snapshot }: { snapshot: RoomSnapshot }) {
  const others = snapshot.canvases.filter((c) => c.playerId !== snapshot.you.playerId);
  if (others.length === 0) return null;
  const names = new Map(snapshot.players.map((p) => [p.id, p.name]));
  return (
    <section>
      <h3>みんなのキャンバス（ライブ）</h3>
      <div className="live-grid">
        {others.map((c) => (
          <figure key={c.chain}>
            <DrawingView segments={c.segments} label={`${names.get(c.playerId)}の絵`} />
            <figcaption>{names.get(c.playerId)}</figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}

function Finished({ snapshot }: { snapshot: RoomSnapshot }) {
  const { completionId, archiveStatus } = snapshot.room;
  return (
    <div className="card">
      <h2>ゲーム終了！</h2>
      {archiveStatus === "complete" ? (
        <button onClick={() => navigate(`/games/${completionId}`)}>結果を見る</button>
      ) : archiveStatus === "failed" ? (
        <p className="muted">結果の保存に失敗しました。自動で再試行しています…</p>
      ) : (
        <p className="muted">結果を保存しています…</p>
      )}
    </div>
  );
}
