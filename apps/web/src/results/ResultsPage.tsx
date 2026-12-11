import { useEffect, useState } from "react";
import type { GameResult } from "@dt/protocol";
import { ApiRequestError, api, loadHistory } from "../api";
import { navigate } from "../router";
import { Avatar, WaitingDots } from "../ui";

export function ResultsPage({ completionId }: { completionId: string }) {
  const token = loadHistory().find((h) => h.completionId === completionId)?.token;
  const [result, setResult] = useState<GameResult | null>(null);
  const [error, setError] = useState<string | null>(
    token ? null : "この結果を見る権限がありません（参加した端末から開いてください）",
  );

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const r = await api.game(completionId, token);
        if (cancelled) return;
        setResult(r);
        if (r.status !== "complete") timer = setTimeout(load, 2000);
      } catch (err) {
        if (cancelled) return;
        setError(
          err instanceof ApiRequestError && (err.status === 403 || err.status === 401)
            ? "この結果を見る権限がありません"
            : "読み込みに失敗しました",
        );
      }
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [completionId, token]);

  if (error) {
    return (
      <div className="card narrow">
        <p className="toast-error">{error}</p>
        <button className="btn btn-yellow" onClick={() => navigate("/")}>
          トップへ
        </button>
      </div>
    );
  }
  if (!result) {
    return (
      <p className="loading">
        読み込み中
        <WaitingDots />
      </p>
    );
  }
  if (result.status !== "complete") {
    return (
      <p className="loading">
        結果をまとめています
        <WaitingDots />
      </p>
    );
  }
  const order = new Map(result.players.map((p, i) => [p.id, i]));
  return (
    <div className="results">
      <header className="results-header">
        <p className="eyebrow">ROOM {result.roomCode}</p>
        <h1>どう伝わった？</h1>
        <p className="muted">{new Date(result.finishedAt).toLocaleString()}</p>
      </header>
      {result.chains.map((chain, ci) => (
        <section key={chain.chain} className={`chain chain-${ci % 4}`}>
          <h2>
            <Avatar name={chain.ownerName} order={order.get(chain.ownerId) ?? 0} size={36} />
            {chain.ownerName} さんのお題から
          </h2>
          <ol className="story">
            {chain.entries.map((e, i) => (
              <li key={e.round} className={`story-step ${i % 2 ? "tilt-r" : "tilt-l"}`}>
                <div className="who">
                  <Avatar name={e.playerName} order={order.get(e.playerId) ?? 0} size={28} />
                  {e.playerName}
                  <span className="who-kind">
                    {e.kind === "write" ? "のお題" : e.kind === "draw" ? "の絵" : "の答え"}
                  </span>
                </div>
                {e.kind === "draw" ? (
                  e.imageUrl ? (
                    <img
                      src={e.imageUrl}
                      alt={`${e.playerName}の絵`}
                      className="result-image"
                      loading="lazy"
                    />
                  ) : null
                ) : (
                  <p className={`said ${e.text ? "" : "said-empty"}`}>
                    {e.text ?? "（時間切れ…）"}
                  </p>
                )}
                {e.timedOut && e.kind === "draw" && <span className="muted small">時間切れ</span>}
              </li>
            ))}
          </ol>
        </section>
      ))}
      <div className="results-footer">
        <button className="btn btn-cyan btn-xl" onClick={() => navigate("/")}>
          もう一回あそぶ
        </button>
      </div>
    </div>
  );
}
