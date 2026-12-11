import type { RoomDO } from "./room/room-do";

export interface AppConfig {
  writeSeconds: number;
  drawSeconds: number;
  voteSeconds: number;
  roomTtlMs: number;
}

function intVar(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readConfig(env: Env): AppConfig {
  return {
    writeSeconds: intVar(env.WRITE_SECONDS, 45),
    drawSeconds: intVar(env.DRAW_SECONDS, 90),
    voteSeconds: intVar(env.VOTE_SECONDS, 60),
    roomTtlMs: intVar(env.ROOM_TTL_HOURS, 24) * 3_600_000,
  };
}

/** Fails closed: refuses to run with a missing or trivially short secret. */
export function sessionSecret(env: Env): string {
  const secret = env.SESSION_SECRET;
  if (!secret || secret.length < 16) {
    throw new Error("SESSION_SECRET is not configured (min 16 chars)");
  }
  return secret;
}

export function roomNamespace(env: Env): DurableObjectNamespace<RoomDO> {
  return env.ROOM as DurableObjectNamespace<RoomDO>;
}
