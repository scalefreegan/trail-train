import { useEffect, useState } from "react";
import type { Connections, Me } from "./gateContract";

/* Whether this backend runs behind the accounts gate (GET /api/settings'
   `gated`), and what the gate says about the person and their connections. */

declare global {
  interface Window {
    /** Written into index.html by the dev server when it runs behind the gate
        (web/vite.config.ts); absent otherwise. */
    __TRAIL_GATED__?: boolean;
  }
}

/** The dev server's own answer, there before the first render; undefined
    when the page carries none, and /api/settings is asked instead. */
export const injectedGated = (): boolean | undefined =>
  typeof window === "undefined" ? undefined : window.__TRAIL_GATED__;

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
  return (await r.json()) as T;
}

/** Fixed for the life of the backend, so asked once; a failure is not kept. */
let gatedAsked: Promise<boolean> | null = null;
let gatedKnown: boolean | null = null;

function askGated(): Promise<boolean> {
  gatedAsked ??= getJson<{ gated?: unknown }>("/api/settings").then(
    (d) => (gatedKnown = d.gated === true),
    () => { gatedAsked = null; return false; },
  );
  return gatedAsked;
}

/** null until the backend has answered: show neither set of instructions.
    Never null behind the gate, where the page says so itself. */
export function useGated(): boolean | null {
  const [gated, setGated] = useState(() => injectedGated() ?? gatedKnown);
  useEffect(() => {
    if (injectedGated() !== undefined) return;
    let cancelled = false;
    void askGated().then((g) => { if (!cancelled) setGated(g); });
    return () => { cancelled = true; };
  }, []);
  return gated;
}

/** One request shared by every card that mounts together. */
let connectionsInFlight: Promise<Connections> | null = null;

function askConnections(): Promise<Connections> {
  connectionsInFlight ??= getJson<Connections>("/__gate/connections")
    .finally(() => { connectionsInFlight = null; });
  return connectionsInFlight;
}

export type ConnectionsAnswer = { data: Connections | null; failed: boolean };

export function useConnections(enabled: boolean): ConnectionsAnswer {
  const [answer, setAnswer] = useState<ConnectionsAnswer>({ data: null, failed: false });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    askConnections().then(
      (data) => { if (!cancelled) setAnswer({ data, failed: false }); },
      () => { if (!cancelled) setAnswer({ data: null, failed: true }); },
    );
    return () => { cancelled = true; };
  }, [enabled]);
  return answer;
}

/** As askConnections: one request shared by everything that asks together. */
let meInFlight: Promise<Me> | null = null;
/** The last answer, so a panel opened later (the intake dialog, after
    person.ts asked at startup) renders for this person from its first frame.
    A different person is a new page load, so it never outlives them. */
let meKnown: Me | null = null;

export function askMe(): Promise<Me> {
  meInFlight ??= getJson<Me>("/__gate/me")
    .then((d) => (meKnown = d))
    .finally(() => { meInFlight = null; });
  return meInFlight;
}

/* Terminal commands and file paths are for whoever can act on them: the
   ungated app, and behind the gate its owner. A friend gets the gated wording,
   and so does anyone the gate has not named yet. */

/** For code outside React; see useTerminalHints. */
export const terminalHints = (): boolean => !injectedGated() || meKnown?.owner === true;

/** null until the backend has said whether it is gated. */
export function useTerminalHints(): boolean | null {
  const gated = useGated();
  const [owner, setOwner] = useState(() => meKnown?.owner === true);
  useEffect(() => {
    if (gated !== true) return;
    let cancelled = false;
    // person.ts has usually asked before the first render
    void (meKnown ? Promise.resolve(meKnown) : askMe()).then(
      (me) => { if (!cancelled) setOwner(me.owner); },
      () => {},
    );
    return () => { cancelled = true; };
  }, [gated]);
  return gated == null ? null : !gated || owner;
}

export function useMe(enabled: boolean): Me | null {
  const [me, setMe] = useState<Me | null>(() => (enabled ? meKnown : null));
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    askMe().then(
      (d) => { if (!cancelled) setMe(d); },
      // the section still offers sign out, which needs no answer from here
      () => {},
    );
    return () => { cancelled = true; };
  }, [enabled]);
  return me;
}
