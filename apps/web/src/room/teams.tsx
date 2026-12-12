import { useEffect, useState, type CSSProperties } from "react";
import {
  LIMITS,
  maxPlayersFor,
  type ChainDetail,
  type ChainSummary,
  type RoomSnapshot,
} from "@dt/protocol";
import { loadHistory, saveName } from "../api";
import { DrawingView } from "../canvas/DrawingView";
import { navigate } from "../router";
import { Avatar, QrCode, TeamBadge, TimerRing, WaitingDots, teamColor, teamName } from "../ui";
import { useCountdown } from "./useCountdown";
import type { RoomConnection } from "./useRoom";

const teamStyle = (team: number) => ({ "--team": teamColor(team) }) as CSSProperties;

// ---------------------------------------------------------------------------
// Lobby: one QR for everyone, the server deals players into teams.
// ---------------------------------------------------------------------------

export function Lobby({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const isHost = snapshot.you.playerId === snapshot.room.hostId;
  const { teamCount, code } = snapshot.room;
  const link = `${location.origin}/r/${code}`;
  const missing = snapshot.teams.reduce(
    (n, t) => n + Math.max(0, LIMITS.minPlayersPerTeam - t.size),
    0,
  );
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
      <div className="lobby-invite">
        <div className="qr-frame">
          <QrCode value={link} label={`部屋 ${code} への参加用QRコード`} />
        </div>
        <div className="lobby-invite-text">
          <p className="eyebrow">スマホのカメラで読みこんでね</p>
          <h2 className="lobby-headline">
            {teamCount > 1 ? (
              <>
                QRを読むだけで
                <br />
                <span className="lobby-headline-hot">自動でチーム分け！</span>
              </>
            ) : (
              <>QRを読んで参加しよう</>
            )}
          </h2>
          <div className="big-code" aria-label={`部屋コード ${code}`}>
            {[...code].map((ch, i) => (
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
        </div>
      </div>

      <NameEditor conn={conn} snapshot={snapshot} />
      {isHost && <TeamCountPicker conn={conn} snapshot={snapshot} />}

      <div className={`team-columns team-columns-${teamCount}`}>
        {snapshot.teams.map((t) => (
          <section key={t.team} className="team-column" style={teamStyle(t.team)}>
            <h3>
              {teamCount > 1 ? teamName(t.team) : "メンバー"}
              <span className="team-size">{t.size}人</span>
            </h3>
            <ul>
              {snapshot.players
                .filter((p) => p.team === t.team)
                .map((p) => (
                  <li
                    key={p.id}
                    className={`team-member pop-in ${p.connected ? "" : "offline"} ${p.id === snapshot.you.playerId ? "me" : ""}`}
                  >
                    <Avatar name={p.name} order={p.order} size={32} dim={!p.connected} />
                    <span>{p.name}</span>
                    {p.id === snapshot.room.hostId && <span aria-label="ホスト">👑</span>}
                    {p.id === snapshot.you.playerId && <small>あなた</small>}
                  </li>
                ))}
              {Array.from({ length: Math.max(0, LIMITS.minPlayersPerTeam - t.size) }, (_, i) => (
                <li key={`empty-${i}`} className="team-member team-member-empty">
                  だれか来て！
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>

      {isHost ? (
        <button
          className="btn btn-pink btn-xl"
          onClick={() => conn.send({ type: "start" })}
          disabled={missing > 0}
        >
          {missing > 0
            ? teamCount > 1
              ? `各チーム${LIMITS.minPlayersPerTeam}人以上必要（あと${missing}人）`
              : `あと${missing}人必要`
            : "ゲームスタート！"}
        </button>
      ) : (
        <p className="waiting">
          {teamCount > 1 && (
            <>
              あなたは <TeamBadge team={snapshot.you.team} /> ！{" "}
            </>
          )}
          ホストがスタートするのを待っています
          <WaitingDots />
        </p>
      )}
      {isHost && <History />}
    </div>
  );
}

/** Lets each player fix their own name before the game starts. */
function NameEditor({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const me = snapshot.players.find((p) => p.id === snapshot.you.playerId);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  if (!me) return null;
  if (!editing) {
    return (
      <p className="name-editor">
        あなたの名前：<strong>{me.name}</strong>
        <button
          type="button"
          className="btn btn-small"
          onClick={() => {
            setName(me.name);
            setEditing(true);
          }}
        >
          ✏️ かえる
        </button>
      </p>
    );
  }
  return (
    <form
      className="name-editor"
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = name.trim();
        if (trimmed && trimmed !== me.name) {
          conn.send({ type: "rename", name: trimmed });
          saveName(trimmed);
        }
        setEditing(false);
      }}
    >
      <input
        value={name}
        maxLength={LIMITS.nameMaxLength}
        onChange={(e) => setName(e.target.value)}
        aria-label="あなたの名前"
        autoFocus
        required
      />
      <button type="submit" className="btn btn-small btn-cyan" disabled={!name.trim()}>
        OK
      </button>
    </form>
  );
}

/** Results of games played on this device. */
function History() {
  const history = loadHistory();
  if (history.length === 0) return null;
  return (
    <details className="history">
      <summary>📚 これまでの結果（{history.length}）</summary>
      <ul>
        {history.map((h) => (
          <li key={h.completionId}>
            <a
              href={`/games/${h.completionId}`}
              onClick={(e) => {
                e.preventDefault();
                navigate(`/games/${h.completionId}`);
              }}
            >
              <span className="history-code">{h.code}</span>
              {new Date(h.finishedAt).toLocaleString()}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}

function TeamCountPicker({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const options = Array.from({ length: LIMITS.maxTeams }, (_, i) => i + 1);
  return (
    <div className="team-picker" role="radiogroup" aria-label="チーム数">
      <span className="team-picker-label">チーム数</span>
      {options.map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={snapshot.room.teamCount === n}
          className={`team-picker-option ${snapshot.room.teamCount === n ? "selected" : ""}`}
          disabled={snapshot.players.length > maxPlayersFor(n)}
          onClick={() => conn.send({ type: "set_teams", teamCount: n })}
        >
          {n === 1 ? "なし" : n}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Voting: judge whether each chain of the other teams got through.
// ---------------------------------------------------------------------------

export function Voting({ conn, snapshot }: { conn: RoomConnection; snapshot: RoomSnapshot }) {
  const { deadline, roundStartedAt } = snapshot.room;
  const remaining = useCountdown(deadline, conn.clockOffset);
  const total =
    deadline !== null && roundStartedAt !== null ? (deadline - roundStartedAt) / 1000 : 0;
  const chains = snapshot.chains ?? [];
  const myTeam = snapshot.you.team;
  const others = chains.filter((c) => c.team !== myTeam);
  const mine = chains.filter((c) => c.team === myTeam);
  const votes = new Map(snapshot.myVotes.map((v) => [v.chain, v.success]));
  const done = snapshot.players.filter((p) => p.submitted).length;
  const { send } = conn;

  // Fetch every chain once (drawings are not part of the snapshot).
  const ids = chains.map((c) => c.chain).join(",");
  useEffect(() => {
    if (ids) send({ type: "view_chains", chains: ids.split(",").map(Number) });
  }, [ids, send]);

  return (
    <div className="card round round-vote pop-in">
      <div className="round-banner">
        <span className="round-sticker">JUDGE</span>
        <div className="round-title">
          <span className="round-icon" aria-hidden>
            ⚖️
          </span>
          <div>
            <h2>判定タイム！</h2>
            <p>ほかのチームのお題は、最後まで伝わった？</p>
          </div>
        </div>
        {remaining !== null && <TimerRing remaining={remaining} total={total} />}
      </div>

      <p className="vote-progress">
        判定 <strong>{votes.size}</strong>/{others.length}
        <span className="muted">
          ・判定おわり {done}/{snapshot.players.length}人
        </span>
      </p>

      <div className="vote-list">
        {others.map((c) => (
          <ChainCard key={c.chain} summary={c} detail={conn.chains[c.chain]} snapshot={snapshot}>
            <div className="judge">
              <button
                type="button"
                className={`btn judge-yes ${votes.get(c.chain) === true ? "selected" : ""}`}
                aria-pressed={votes.get(c.chain) === true}
                onClick={() => send({ type: "vote", chain: c.chain, success: true })}
              >
                ⭕ 伝わった！
              </button>
              <button
                type="button"
                className={`btn judge-no ${votes.get(c.chain) === false ? "selected" : ""}`}
                aria-pressed={votes.get(c.chain) === false}
                onClick={() => send({ type: "vote", chain: c.chain, success: false })}
              >
                ❌ 伝わらなかった
              </button>
            </div>
          </ChainCard>
        ))}
      </div>

      {votes.size >= others.length && (
        <div className="submitted pop-in">
          <span className="submitted-check">✓</span>
          <p>
            判定完了！ ほかの人を待っています
            <WaitingDots />
          </p>
        </div>
      )}

      {mine.length > 0 && (
        <details className="own-chains">
          <summary>
            <TeamBadge team={myTeam} small /> 自分のチームの伝言（判定はほかのチームがします）
          </summary>
          <div className="vote-list">
            {mine.map((c) => (
              <ChainCard
                key={c.chain}
                summary={c}
                detail={conn.chains[c.chain]}
                snapshot={snapshot}
              />
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function ChainCard({
  summary,
  detail,
  snapshot,
  children,
}: {
  summary: ChainSummary;
  detail: ChainDetail | undefined;
  snapshot: RoomSnapshot;
  children?: React.ReactNode;
}) {
  const players = new Map(snapshot.players.map((p) => [p.id, p]));
  const owner = players.get(summary.ownerId);
  return (
    <article className="chain-card" style={teamStyle(summary.team)}>
      <header>
        <TeamBadge team={summary.team} small />
        <span className="chain-owner">{owner?.name} さんのお題</span>
      </header>
      {detail ? (
        <ol className="chain-strip">
          {detail.entries.map((e) => {
            const p = players.get(e.playerId);
            return (
              <li key={e.round} className={`chain-step chain-step-${e.kind}`}>
                {e.kind === "draw" ? (
                  <DrawingView segments={e.segments ?? []} label={`${p?.name}の絵`} />
                ) : (
                  <p className={e.text ? "" : "said-empty"}>{e.text ?? "（時間切れ…）"}</p>
                )}
                <span className="chain-step-who">
                  {p && <Avatar name={p.name} order={p.order} size={18} />}
                  {p?.name}
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="chain-gist">
          「{summary.first ?? "…"}」 → 「{summary.last.text ?? "…"}」
          <WaitingDots />
        </p>
      )}
      {children}
    </article>
  );
}

// ---------------------------------------------------------------------------
// Scoreboard
// ---------------------------------------------------------------------------

export interface Standing {
  team: number;
  score: number;
  rank: number;
  members: { id: string; name: string; order: number }[];
}

export function Scoreboard({ standings }: { standings: Standing[] }) {
  const sorted = [...standings].sort((a, b) => a.rank - b.rank || a.team - b.team);
  const winners = sorted.filter((s) => s.rank === 1);
  const draw = winners.length > 1;
  return (
    <section className="scoreboard">
      <p className="scoreboard-title">
        {draw ? (
          "引き分け！"
        ) : (
          <>
            <TeamBadge team={winners[0]!.team} /> の勝ち！
          </>
        )}
      </p>
      <ol>
        {sorted.map((s, i) => (
          <li
            key={s.team}
            className={`score-row ${s.rank === 1 ? "score-winner" : ""}`}
            style={{ ...teamStyle(s.team), animationDelay: `${0.15 + i * 0.12}s` }}
          >
            <span className="score-rank">{s.rank === 1 ? "👑" : `${s.rank}位`}</span>
            <span className="score-team">
              {teamName(s.team)}
              <span className="score-members">
                {s.members.map((m) => (
                  <Avatar key={m.id} name={m.name} order={m.order} size={22} />
                ))}
              </span>
            </span>
            <span className="score-bar" aria-hidden>
              <i style={{ width: `${s.score}%` }} />
            </span>
            <span className="score-value">
              {s.score}
              <small>点</small>
            </span>
          </li>
        ))}
      </ol>
      <p className="muted small">点数 = ほかのチームに「伝わった！」と判定された割合</p>
    </section>
  );
}

export function standingsFromSnapshot(snapshot: RoomSnapshot): Standing[] | null {
  if (snapshot.room.teamCount < 2 || snapshot.teams.some((t) => t.score === null)) return null;
  return snapshot.teams.map((t) => ({
    team: t.team,
    score: t.score!,
    rank: t.rank!,
    members: snapshot.players.filter((p) => p.team === t.team),
  }));
}
