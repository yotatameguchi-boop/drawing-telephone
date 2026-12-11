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
      <form className="card" onSubmit={create}>
        <h2>部屋を作る</h2>
        <label>
          名前
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={LIMITS.nameMaxLength}
            required
          />
        </label>
        <button type="submit" disabled={busy || !name.trim()}>
          作成
        </button>
      </form>
      <form className="card" onSubmit={join}>
        <h2>部屋に参加する</h2>
        <label>
          部屋コード
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            maxLength={6}
            placeholder="ABC234"
            required
          />
        </label>
        <button type="submit">参加</button>
      </form>
      {error && <p className="error">{error}</p>}
      {history.length > 0 && (
        <section className="card">
          <h2>これまでの結果</h2>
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
                  {new Date(h.finishedAt).toLocaleString()}（部屋 {h.code}）
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
