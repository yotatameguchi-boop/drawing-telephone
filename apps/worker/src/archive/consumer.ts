import type { ArchiveStatus } from "@dt/protocol";
import { roomNamespace } from "../config";
import { GamesRepository, type SavedEntry } from "../db/games-repo";
import { errorMessage, log } from "../log";
import { renderSvg } from "./svg";
import { completionMessageSchema, type CompletionMessage, type CompletionPayload } from "./types";

export interface ArchiveDeps {
  games: Pick<GamesRepository, "get" | "beginAttempt" | "complete" | "markFailed">;
  bucket: Pick<R2Bucket, "put">;
  loadPayload(msg: CompletionMessage): Promise<CompletionPayload>;
  notify(msg: CompletionMessage, status: ArchiveStatus, error?: string): Promise<void>;
  now(): number;
}

export const archiveKey = (completionId: string) => `games/${completionId}/archive.json`;
export const drawingKey = (completionId: string, chain: number, round: number) =>
  `games/${completionId}/drawings/${chain}-${round}.svg`;

export function depsFromEnv(env: Env): ArchiveDeps {
  const rooms = roomNamespace(env);
  const stub = (msg: CompletionMessage) => rooms.get(rooms.idFromString(msg.doId));
  return {
    games: new GamesRepository(env.DB),
    bucket: env.ARCHIVE,
    loadPayload: (msg) => stub(msg).getCompletionPayload(msg.completionId),
    notify: (msg, status, error) => stub(msg).markArchive(msg.completionId, status, error),
    now: () => Date.now(),
  };
}

/**
 * Archives one finished game. Safe to run any number of times for the same
 * `completionId`: R2 keys are deterministic (overwrite with identical content)
 * and D1 writes are upserts, so redelivery never duplicates data.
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

    const entries: SavedEntry[] = [];
    for (const e of payload.entries) {
      let imageKey: string | null = null;
      if (e.kind === "draw") {
        imageKey = drawingKey(msg.completionId, e.chain, e.round);
        await deps.bucket.put(imageKey, renderSvg(e.segments ?? []), {
          httpMetadata: { contentType: "image/svg+xml" },
        });
      }
      entries.push({
        chain: e.chain,
        team: e.team,
        round: e.round,
        playerId: e.playerId,
        kind: e.kind,
        text: e.text,
        imageKey,
        timedOut: e.timedOut,
      });
    }

    // Full event-free archive (no token hashes) for later reprocessing.
    const key = archiveKey(msg.completionId);
    const players = msg.players.map(({ id, name, order, team }) => ({ id, name, order, team }));
    await deps.bucket.put(
      key,
      JSON.stringify({
        version: 2,
        ...msg,
        players,
        entries: payload.entries,
        votes: payload.votes,
        scores: payload.scores,
      }),
      { httpMetadata: { contentType: "application/json" } },
    );

    await deps.games.complete(
      msg.completionId,
      { entries, votes: payload.votes, scores: payload.scores },
      key,
      deps.now(),
    );
  } catch (err) {
    const error = errorMessage(err);
    await deps.games.markFailed(msg.completionId, error, deps.now()).catch((e) =>
      log("error", "archive.mark_failed_failed", {
        completionId: msg.completionId,
        error: errorMessage(e),
      }),
    );
    await deps.notify(msg, "failed", error).catch(() => {});
    throw err;
  }
  await deps.notify(msg, "complete").catch((e) =>
    log("warn", "archive.notify_failed", {
      completionId: msg.completionId,
      error: errorMessage(e),
    }),
  );
  return "archived";
}

export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 5 * 2 ** Math.max(0, attempts - 1));
}

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: ArchiveDeps = depsFromEnv(env),
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = completionMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      log("error", "archive.invalid_message", {
        id: message.id,
        issues: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      message.ack();
      continue;
    }
    const msg = parsed.data;
    try {
      const outcome = await archiveCompletion(msg, deps);
      log("info", `archive.${outcome}`, {
        completionId: msg.completionId,
        attempts: message.attempts,
      });
      message.ack();
    } catch (err) {
      const delaySeconds = retryDelaySeconds(message.attempts);
      log("error", "archive.failed", {
        completionId: msg.completionId,
        attempts: message.attempts,
        retryInSeconds: delaySeconds,
        error: errorMessage(err),
      });
      message.retry({ delaySeconds });
    }
  }
}
