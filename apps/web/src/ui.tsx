import type { CSSProperties } from "react";

/** Vivid palette shared by avatars, banners and the pen. */
export const PALETTE = [
  "#ff3d7f",
  "#1ec8ff",
  "#ffd23f",
  "#3ddc84",
  "#7a3cff",
  "#ff8a1f",
  "#ff5cf0",
  "#00d1b2",
];

export const playerColor = (order: number) => PALETTE[order % PALETTE.length]!;

export function Logo() {
  const text = "お絵描き伝言ゲーム";
  return (
    <span className="logo" aria-label={text}>
      {[...text].map((ch, i) => (
        <span
          key={i}
          aria-hidden
          style={
            { color: PALETTE[i % PALETTE.length], animationDelay: `${i * 0.08}s` } as CSSProperties
          }
        >
          {ch}
        </span>
      ))}
    </span>
  );
}

export function Avatar({
  name,
  order,
  size = 44,
  dim = false,
}: {
  name: string;
  order: number;
  size?: number;
  dim?: boolean;
}) {
  return (
    <span
      className={`avatar ${dim ? "avatar-dim" : ""}`}
      style={{ background: playerColor(order), width: size, height: size, fontSize: size * 0.45 }}
      aria-hidden
    >
      {[...name.trim()][0] ?? "?"}
    </span>
  );
}

/** Circular countdown. Turns hot and pulses in the last 10 seconds. */
export function TimerRing({ remaining, total }: { remaining: number; total: number }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  const ratio = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
  const urgent = remaining <= 10;
  return (
    <div
      className={`timer ${urgent ? "timer-urgent" : ""}`}
      role="timer"
      aria-label={`残り${remaining}秒`}
    >
      <svg viewBox="0 0 64 64" aria-hidden>
        <circle cx="32" cy="32" r={r} className="timer-track" />
        <circle
          cx="32"
          cy="32"
          r={r}
          className="timer-bar"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - ratio)}
        />
      </svg>
      <span className="timer-num">{remaining}</span>
    </div>
  );
}

/** Decorative CSS confetti burst. */
export function Confetti({ pieces = 36 }: { pieces?: number }) {
  return (
    <div className="confetti" aria-hidden>
      {Array.from({ length: pieces }, (_, i) => (
        <i
          key={i}
          style={
            {
              "--x": `${(i * 37) % 100}%`,
              "--d": `${(i % 7) * 0.12}s`,
              "--r": `${(i * 53) % 360}deg`,
              background: PALETTE[i % PALETTE.length],
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

export function WaitingDots() {
  return (
    <span className="dots" aria-hidden>
      <i />
      <i />
      <i />
    </span>
  );
}
