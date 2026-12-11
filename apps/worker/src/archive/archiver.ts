import type { ArchiveStatus } from "@dt/protocol";
import type { GamesRepository, SavedEntry } from "../db/games-repo";
import { errorMessage } from "../log";
import type { CompletionMessage, CompletionPayload } from "./types";

export interface ArchiveDeps {
  games: Pick<GamesRepository, "get" | "beginAttempt" | "complete" | "markFailed">;
  loadPayload(msg: CompletionMessage): Promise<CompletionPayload>;
  notify(msg: CompletionMessage, status: ArchiveStatus, error?: string): Promise<void>;
  now(): number;
}

/**
 * Archives one finished game into D1. Safe to run any number of times for the
 * same `completionId`: every write is an upsert and the final batch is atomic,
 * so a retry never duplicates or half-writes data. Drawings are stored as their
 * validated stroke data and rendered to SVG when requested.
 */
export async function archiveCompletion(
  msg: CompletionMessage,
  deps: ArchiveDeps,
): Promise<"archived" | "duplicate"> {
  const existing = await deps.games.get(msg.completionId);
  if (existing?.status === "complete") {
    await deps.notify(msg, "complete").catch(() => {});
    return "duplicate";
  }
  try {
    await deps.games.beginAttempt(msg, deps.now());
    const payload = await deps.loadPayload(msg);
    const entries: SavedEntry[] = payload.entries.map((e) => ({
      chain: e.chain,
      team: e.team,
      round: e.round,
      playerId: e.playerId,
      kind: e.kind,
      text: e.text,
      drawing: e.kind === "draw" ? JSON.stringify(e.segments ?? []) : null,
      timedOut: e.timedOut,
    }));
    await deps.games.complete(
      msg.completionId,
      { entries, votes: payload.votes, scores: payload.scores },
      deps.now(),
    );
  } catch (err) {
    const error = errorMessage(err);
    await deps.games.markFailed(msg.completionId, error, deps.now()).catch(() => {});
    await deps.notify(msg, "failed", error).catch(() => {});
    throw err;
  }
  await deps.notify(msg, "complete").catch(() => {});
  return "archived";
}

/** Backoff between archive attempts: 5s, 10s, 20s ... capped at 5 minutes. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 5 * 2 ** Math.max(0, attempts - 1));
}
