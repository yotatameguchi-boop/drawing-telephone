import { useEffect, useState } from "react";
import type { GameResult } from "@dt/protocol";
import { ApiRequestError, api, loadHistory } from "../api";
import { navigate } from "../router";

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
      <div className="card">
        <p className="error">{error}</p>
        <button onClick={() => navigate("/")}>トップへ</button>
      </div>
    );
  }
  if (!result) return <p className="muted">読み込み中…</p>;
  if (result.status !== "complete") {
    return <p className="muted">結果を保存しています…（{result.status}）</p>;
  }
  return (
    <div className="results">
      <h2>結果（部屋 {result.roomCode}）</h2>
      <p className="muted">{new Date(result.finishedAt).toLocaleString()}</p>
      {result.chains.map((chain) => (
        <section key={chain.chain} className="chain">
          <h3>{chain.ownerName} さんのお題から</h3>
          <ol>
            {chain.entries.map((e) => (
              <li key={e.round}>
                <span className="who">{e.playerName}</span>
                {e.kind === "draw" ? (
                  e.imageUrl ? (
                    <img src={e.imageUrl} alt={`${e.playerName}の絵`} className="result-image" />
                  ) : null
                ) : (
                  <span className="said">{e.text ?? "（時間切れ）"}</span>
                )}
                {e.timedOut && e.kind === "draw" && <span className="muted">（時間切れ）</span>}
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
