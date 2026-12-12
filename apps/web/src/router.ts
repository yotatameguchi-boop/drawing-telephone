import { useSyncExternalStore } from "react";

/** Minimal History API router; the app has three routes. */
export function navigate(path: string, options: { replace?: boolean } = {}): void {
  if (options.replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

function subscribe(callback: () => void) {
  addEventListener("popstate", callback);
  return () => removeEventListener("popstate", callback);
}

export function usePath(): string {
  return useSyncExternalStore(subscribe, () => location.pathname);
}
