import { useState } from "react";
import { LIMITS, roomCodeSchema } from "@dt/protocol";
import { teamColor } from "./ui";
import { api, loadHistory, loadName, saveCredentials, saveName } from "./api";
import { navigate } from "./router";

export function Home() {
  const [name, setName] = useState(loadName);
  const [code, setCode] = useState("");
  const [teamCount, setTeamCount] = useState(2);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const history = loadHistory();

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const creds = await api.createRoom(name, teamCount);
      saveName(name);
      saveCredentials(creds);
      navigate(`/r/${creds.code}`);
    } catch {
      setError("部屋を作れませんでした");
    } finally {
      setBusy(false);
    }
  };

  const join = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = roomCodeSchema.safeParse(code);
    if (!parsed.success) return setError("部屋コードは6文字です");
    navigate(`/r/${parsed.data}`);
  };

  return (
    <div className="home">
      <section className="hero">
        <p className="hero-kicker">QRを読むだけで自動チーム分け！ リアルタイムお絵描き</p>
        <h1 className="hero-title">
          <span className="hl-pink">描いて、</span>
          <span className="hl-cyan">伝えて、</span>
          <span className="hl-yellow">大爆笑。</span>
        </h1>
        <p className="hero-lead">
          お題を絵にして、絵をことばにして、また絵にして…。最後にどんな話になったか、みんなで見返そう！
        </p>
      </section>

      <form className="card card-pink tilt-l" onSubmit={create}>
        <h2>🎨 部屋をつくる</h2>
        <label>
          あなたの名前
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={LIMITS.nameMaxLength}
            placeholder="ニックネーム"
            required
          />
        </label>
        <div className="team-picker" role="radiogroup" aria-label="チーム数">
          <span className="team-picker-label">チーム対抗</span>
          {Array.from({ length: LIMITS.maxTeams }, (_, i) => i + 1).map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={teamCount === n}
              className={`team-picker-option ${teamCount === n ? "selected" : ""}`}
              onClick={() => setTeamCount(n)}
            >
              {n === 1 ? "なし" : n}
            </button>
          ))}
        </div>
        <p className="muted small team-picker-hint">
          {teamCount > 1 ? (
            <>
              {Array.from({ length: teamCount }, (_, t) => (
                <i key={t} className="team-dot" style={{ background: teamColor(t) }} />
              ))}
              {teamCount}チームで対戦。あとから変えられます
            </>
          ) : (
            "みんなで1つの伝言ゲーム"
          )}
        </p>
        <button type="submit" className="btn btn-pink btn-block" disabled={busy || !name.trim()}>
          部屋をつくる！
        </button>
      </form>

      <form className="card card-cyan tilt-r" onSubmit={join}>
        <h2>🚪 部屋にはいる</h2>
        <label>
          部屋コード
          <input
            className="code-input"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            maxLength={6}
            placeholder="ABC234"
            autoCapitalize="characters"
            required
          />
        </label>
        <button type="submit" className="btn btn-cyan btn-block">
          はいる！
        </button>
      </form>

      {error && <p className="toast-error">{error}</p>}

      {history.length > 0 && (
        <section className="card history">
          <h2>📚 これまでの結果</h2>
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
        </section>
      )}
    </div>
  );
}
