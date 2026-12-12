import { useEffect, useState } from "react";
import type { PlayerCredentials } from "@dt/protocol";
import { api, loadName, saveCredentials } from "./api";
import { navigate } from "./router";
import { WaitingDots } from "./ui";

/** Name the opener gets until they change it in the lobby. */
export const DEFAULT_HOST_NAME = "ホスト";
const DEFAULT_TEAM_COUNT = 2;

// One room per visit, even when React runs the effect twice (StrictMode).
let pending: Promise<PlayerCredentials> | null = null;

/**
 * Opening the top page creates a room right away and shows its QR code: there
 * is no "create" or "join by code" form. Everyone else joins by scanning.
 */
export function Home() {
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    pending ??= api.createRoom(loadName().trim() || DEFAULT_HOST_NAME, DEFAULT_TEAM_COUNT);
    pending.then(
      (creds) => {
        pending = null;
        saveCredentials(creds);
        if (!cancelled) navigate(`/r/${creds.code}`, { replace: true });
      },
      () => {
        pending = null;
        if (!cancelled) setError(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  if (error) {
    return (
      <div className="card narrow pop-in">
        <p className="toast-error">部屋を準備できませんでした</p>
        <button
          className="btn btn-pink btn-block"
          onClick={() => {
            setError(false);
            setAttempt((n) => n + 1);
          }}
        >
          もう一度ためす
        </button>
      </div>
    );
  }
  return (
    <p className="loading">
      部屋を準備中
      <WaitingDots />
    </p>
  );
}
