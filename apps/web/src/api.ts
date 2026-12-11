import type { ApiError, GameResult, PlayerCredentials, TicketResponse } from "@dt/protocol";

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("content-type", "application/json");
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(
      res.status,
      body?.error.code ?? "http_error",
      body?.error.message ?? res.statusText,
    );
  }
  return res.json() as Promise<T>;
}

export const api = {
  createRoom: (name: string, teamCount: number) =>
    request<PlayerCredentials>("/api/rooms", {
      method: "POST",
      body: JSON.stringify({ name, teamCount }),
    }),
  joinRoom: (code: string, name: string) =>
    request<PlayerCredentials>(`/api/rooms/${code}/join`, {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  ticket: (creds: PlayerCredentials) =>
    request<TicketResponse>(`/api/rooms/${creds.code}/ticket`, {
      method: "POST",
      token: creds.token,
    }),
  game: (completionId: string, token: string) =>
    request<GameResult>(`/api/games/${completionId}`, { token }),
};

export function socketUrl(code: string, ticket: string): string {
  const url = new URL(`/api/rooms/${code}/ws`, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

// ---------------------------------------------------------------------------
// Local storage: credentials per room and a history of finished games.
// ---------------------------------------------------------------------------

const roomKey = (code: string) => `dt:room:${code}`;

export function loadCredentials(code: string): PlayerCredentials | null {
  try {
    const raw = localStorage.getItem(roomKey(code));
    return raw ? (JSON.parse(raw) as PlayerCredentials) : null;
  } catch {
    return null;
  }
}

export function saveCredentials(creds: PlayerCredentials): void {
  localStorage.setItem(roomKey(creds.code), JSON.stringify(creds));
}

export function forgetCredentials(code: string): void {
  localStorage.removeItem(roomKey(code));
}

export interface HistoryItem {
  completionId: string;
  code: string;
  token: string;
  finishedAt: number;
}

const HISTORY_KEY = "dt:history";

export function loadHistory(): HistoryItem[] {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]") as HistoryItem[];
  } catch {
    return [];
  }
}

export function rememberGame(item: HistoryItem): void {
  const rest = loadHistory().filter((h) => h.completionId !== item.completionId);
  localStorage.setItem(HISTORY_KEY, JSON.stringify([item, ...rest].slice(0, 50)));
}

export function loadName(): string {
  return localStorage.getItem("dt:name") ?? "";
}

export function saveName(name: string): void {
  localStorage.setItem("dt:name", name);
}
