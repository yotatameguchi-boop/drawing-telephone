import type { RoomEvent, RoomSnapshot } from "@dt/protocol";

/** Applies one sequenced event to a snapshot. Pure; returns a new object. */
export function applyEvent(snap: RoomSnapshot, event: RoomEvent): RoomSnapshot {
  const next: RoomSnapshot = { ...snap, seq: event.seq };
  switch (event.type) {
    case "player_joined":
      if (!snap.players.some((p) => p.id === event.player.id)) {
        next.players = [...snap.players, { ...event.player, submitted: false }];
        next.teams = snap.teams.map((t) =>
          t.team === event.player.team ? { ...t, size: t.size + 1 } : t,
        );
      }
      break;
    case "player_renamed":
      next.players = snap.players.map((p) =>
        p.id === event.playerId ? { ...p, name: event.name } : p,
      );
      break;
    case "presence":
      next.players = snap.players.map((p) =>
        p.id === event.playerId ? { ...p, connected: event.connected } : p,
      );
      break;
    case "submitted":
      if (event.round === snap.room.round) {
        next.players = snap.players.map((p) =>
          p.id === event.playerId ? { ...p, submitted: true } : p,
        );
        if (event.playerId === snap.you.playerId && snap.task) {
          next.task = { ...snap.task, submitted: true };
        }
      }
      break;
    case "stroke":
      if (event.round === snap.room.round) {
        next.canvases = snap.canvases.map((c) =>
          c.chain === event.chain ? { ...c, segments: [...c.segments, ...event.segments] } : c,
        );
      }
      break;
    case "cleared":
      if (event.round === snap.room.round) {
        next.canvases = snap.canvases.map((c) =>
          c.chain === event.chain ? { ...c, segments: [] } : c,
        );
      }
      break;
    case "voted":
      if (snap.room.status === "voting") {
        next.players = snap.players.map((p) =>
          p.id === event.playerId ? { ...p, submitted: true } : p,
        );
      }
      break;
    case "archive":
      next.room = { ...snap.room, archiveStatus: event.status };
      break;
    case "teams_changed":
    case "game_started":
    case "round_started":
    case "voting_started":
    case "game_finished":
      // A per-player snapshot follows these events.
      break;
  }
  return next;
}
