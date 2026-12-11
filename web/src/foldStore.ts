import { useSyncExternalStore } from "react";

/* Which folds are open — see fold.tsx. Remembered per fold id. */

const KEY = "folds.v1";
type State = Record<string, boolean>;
const listeners = new Set<() => void>();
let cache: State | null = null;

function read(): State {
  if (cache) return cache;
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    cache = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as State) : {};
  } catch {
    cache = {};
  }
  return cache!;
}

/** Open or close folds by id (several at once for "collapse all"). */
export function setFolds(ids: string[], open: boolean) {
  const next = { ...read() };
  for (const id of ids) next[id] = open;
  cache = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* private mode: not remembered */ }
  listeners.forEach((l) => l());
}

// Another tab changed the folds: drop the cache so this tab re-reads them
// (and so its next write starts from theirs, not from a stale copy).
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== null && e.key !== KEY) return;
    cache = null;
    listeners.forEach((l) => l());
  });
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** Folds that start closed: reference detail under a view's main answer.
    Everything else starts open. Either way, a choice once made is kept. */
const STARTS_CLOSED = new Set(["race.climbs"]);

/** Whether each of `ids` is open (a fold never touched takes its default). */
export function useFolds(ids: string[]): boolean[] {
  const s = useSyncExternalStore(subscribe, read, read);
  return ids.map((id) => s[id] ?? !STARTS_CLOSED.has(id));
}
