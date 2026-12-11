import { useState } from "react";
import { LIMITS, roomCodeSchema } from "@dt/protocol";
import { api, loadHistory, loadName, saveCredentials, saveName } from "./api";
import { navigate } from "./router";

export function Home() {
  const [name, setName] = useState(loadName);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const history = loadHistory();

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const creds = await api.createRoom(name);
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
        <p className="hero-kicker">2〜8人であそぶ リアルタイムお絵描き</p>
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
