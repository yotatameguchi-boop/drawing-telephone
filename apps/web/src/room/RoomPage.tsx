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
import { Avatar, Confetti, TimerRing, WaitingDots } from "../ui";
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
    <form className="card card-cyan narrow pop-in" onSubmit={submit}>
      <p className="eyebrow">招待されました！</p>
      <h2>
        部屋 <span className="code-inline">{code}</span> に参加
      </h2>
      <label>
        あなたの名前
        <input
          value={name}
          maxLength={LIMITS.nameMaxLength}
          onChange={(e) => setName(e.target.value)}
          placeholder="ニックネーム"
          required
          autoFocus
        />
      </label>
      <button type="submit" className="btn btn-cyan btn-block" disabled={busy || !name.trim()}>
        参加する
      </button>
      {error && <p className="toast-error">{error}</p>}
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
      <div className="card narrow">
        <p className="toast-error">{fatal}</p>
        <button
          className="btn btn-yellow"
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
  if (!snapshot) {
    return (
      <p className="loading">
        接続中
        <WaitingDots />
      </p>
    );
  }

  return (
    <div className="room">
      <header className="room-header">
        <span className="room-code-small">
          ROOM <strong>{snapshot.room.code}</strong>
        </span>
        <ConnectionBadge status={status} />
      </header>
      {conn.lastError && <p className="toast-error small">{conn.lastError}</p>}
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
  return (
    <span className={`badge badge-${status}`}>
      <i />
      {label}
    </span>
  );
}

function PlayerList({ snapshot }: { snapshot: RoomSnapshot }) {
  const playing = snapshot.room.status === "playing";
  return (
    <ul className="players">
      {snapshot.players.map((p) => (
        <li
          key={p.id}
          className={`player ${p.connected ? "" : "offline"} ${p.id === snapshot.you.playerId ? "me" : ""}`}
        >
          <span className="player-avatar">
            <Avatar name={p.name} order={p.order} dim={!p.connected} />
            {p.id === snapshot.room.hostId && (
              <span className="crown" title="ホスト">
                👑
              </span>
            )}
            {playing && p.submitted && <span className="done-mark">✓</span>}
          </span>
          <span className="player-name">
            {p.name}
            {p.id === snapshot.you.playerId && <small>あなた</small>}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Lobby({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const isHost = snapshot.you.playerId === snapshot.room.hostId;
  const enough = snapshot.players.length >= LIMITS.minPlayers;
  const link = `${location.origin}/r/${snapshot.room.code}`;
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable: the link is still visible
    }
  };
  return (
    <div className="card lobby pop-in">
      <p className="eyebrow">友だちにこのコードを伝えてね</p>
      <div className="big-code" aria-label={`部屋コード ${snapshot.room.code}`}>
        {[...snapshot.room.code].map((ch, i) => (
          <span key={i} style={{ animationDelay: `${i * 0.07}s` }}>
            {ch}
          </span>
        ))}
      </div>
      <div className="share">
        <input
          readOnly
          value={link}
          onFocus={(e) => e.currentTarget.select()}
          aria-label="招待リンク"
        />
        <button type="button" className="btn btn-yellow" onClick={copy}>
          {copied ? "コピーした！" : "リンクをコピー"}
        </button>
      </div>
      <p className="lobby-count">
        いま <strong>{snapshot.players.length}</strong> 人 / 最大 {LIMITS.maxPlayers} 人
      </p>
      {isHost ? (
        <button
          className="btn btn-pink btn-xl"
          onClick={() => conn.send({ type: "start" })}
          disabled={!enough}
        >
          {enough ? "ゲームスタート！" : `あと${LIMITS.minPlayers - snapshot.players.length}人必要`}
        </button>
      ) : (
        <p className="waiting">
          ホストがスタートするのを待っています
          <WaitingDots />
        </p>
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

const ROUND_COPY = {
  write: { title: "お題を書こう", sub: "みんなが描きたくなるお題をどうぞ", icon: "✍️" },
  draw: { title: "絵にしよう", sub: "ことばは使わず、絵だけで伝えて！", icon: "🎨" },
  guess: { title: "これは何？", sub: "前の人の絵を、ことばにしよう", icon: "🔍" },
} as const;

function Round({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const task = snapshot.task;
  const { round, roundCount, roundKind, deadline, roundStartedAt } = snapshot.room;
  const remaining = useCountdown(deadline, conn.clockOffset);
  const total =
    deadline !== null && roundStartedAt !== null ? (deadline - roundStartedAt) / 1000 : 0;
  const copy = ROUND_COPY[roundKind!];
  const submittedCount = snapshot.players.filter((p) => p.submitted).length;

  return (
    <div className={`card round round-${roundKind}`} key={round}>
      <div className="round-banner">
        <span className="round-sticker">
          ROUND {round! + 1}/{roundCount}
        </span>
        <div className="round-title">
          <span className="round-icon" aria-hidden>
            {copy.icon}
          </span>
          <div>
            <h2>{copy.title}</h2>
            <p>{copy.sub}</p>
          </div>
        </div>
        {remaining !== null && <TimerRing remaining={remaining} total={total} />}
      </div>

      {task?.prompt?.kind === "text" && (
        <div className="prompt-bubble">
          <span className="prompt-label">お題</span>
          <p>{task.prompt.text ?? "（前の人は時間切れ…自由に描こう！）"}</p>
        </div>
      )}
      {task?.prompt?.kind === "drawing" && (
        <div className="prompt-frame">
          <span className="prompt-label">前の人の絵</span>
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
            round={round!}
            submitted={task.submitted}
            text={task.text}
          />
        )
      )}

      {task?.submitted && (
        <div className="submitted pop-in">
          <span className="submitted-check">✓</span>
          <p>
            提出しました！ みんなを待っています（{submittedCount}/{snapshot.players.length}）
            <WaitingDots />
          </p>
        </div>
      )}
      {roundKind === "draw" && <LiveCanvases snapshot={snapshot} />}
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
    <form onSubmit={submit} className="answer">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={LIMITS.textMaxLength}
        disabled={props.submitted}
        placeholder={props.round === 0 ? "例：月でお餅をつくうさぎ" : "答えを入力"}
        aria-label={props.round === 0 ? "お題" : "答え"}
        autoFocus
      />
      <button type="submit" className="btn btn-pink" disabled={props.submitted || !text.trim()}>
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
    <DrawingCanvas
      segments={segments}
      disabled={task.submitted || conn.status !== "open"}
      onBatch={(segs) => conn.sendStrokes(round, segs)}
      onClear={() => conn.clear(round)}
      onDone={() => conn.send({ type: "submit", round })}
    />
  );
}

function LiveCanvases({ snapshot }: { snapshot: RoomSnapshot }) {
  const others = snapshot.canvases.filter((c) => c.playerId !== snapshot.you.playerId);
  if (others.length === 0) return null;
  const players = new Map(snapshot.players.map((p) => [p.id, p]));
  return (
    <section className="live">
      <h3>
        <span className="live-dot" /> みんなのキャンバス
      </h3>
      <div className="live-grid">
        {others.map((c) => {
          const p = players.get(c.playerId);
          return (
            <figure key={c.chain} className={p?.submitted ? "is-done" : ""}>
              <DrawingView segments={c.segments} label={`${p?.name}の絵`} />
              <figcaption>
                {p && <Avatar name={p.name} order={p.order} size={22} />}
                {p?.name}
                {p?.submitted && " ✓"}
              </figcaption>
            </figure>
          );
        })}
      </div>
    </section>
  );
}

function Finished({ snapshot }: { snapshot: RoomSnapshot }) {
  const { completionId, archiveStatus } = snapshot.room;
  return (
    <div className="card finished pop-in">
      <Confetti />
      <p className="eyebrow">GAME OVER</p>
      <h2 className="finished-title">おつかれさま！</h2>
      {archiveStatus === "complete" ? (
        <button className="btn btn-pink btn-xl" onClick={() => navigate(`/games/${completionId}`)}>
          結果を見る 🎉
        </button>
      ) : archiveStatus === "failed" ? (
        <p className="waiting">
          結果の保存に失敗しました。自動で再試行しています
          <WaitingDots />
        </p>
      ) : (
        <p className="waiting">
          結果をまとめています
          <WaitingDots />
        </p>
      )}
    </div>
  );
}
