import { useCallback, useEffect, useRef, useState } from "react";

/* ------------------------------------------------------------------ */
/*  The settings page's hash route.                                    */
/*                                                                    */
/*  `#/settings/<tab>[/<source>]`, a hash for the same reasons as      */
/*  `#/race-day` (race/hashRoute.ts): no router, no server rewrite,     */
/*  and a "reconnect calendar" link can land on the right card.        */
/*                                                                    */
/*  Switching tabs REPLACES the entry, so the browser's back button    */
/*  leaves settings rather than walking back through its tabs. Leaving */
/*  — by back, by a link, by a tab in the command bar — asks first     */
/*  when the form has unsaved edits (`guard`).                         */
/* ------------------------------------------------------------------ */

export const SETTINGS_TABS = ["athlete", "goals", "notes", "calendar", "connections"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

export const SETTINGS_TAB_LABEL: Record<SettingsTab, string> = {
  athlete: "Athlete",
  goals: "Goals",
  notes: "Coach notes",
  calendar: "Calendar",
  connections: "Connections",
};

export const CONNECTION_KEYS = ["strava", "oura", "google", "coach"] as const;
export type ConnectionKey = (typeof CONNECTION_KEYS)[number];

export type SettingsRoute = { tab: SettingsTab; focus: ConnectionKey | null };

const PREFIX = "#/settings";

const isTab = (s: string | undefined): s is SettingsTab =>
  !!s && (SETTINGS_TABS as readonly string[]).includes(s);
const isConnection = (s: string | undefined): s is ConnectionKey =>
  !!s && (CONNECTION_KEYS as readonly string[]).includes(s);

/** null when the hash is not a settings page; an unknown tab reads as the first. */
export function parseSettingsHash(hash: string): SettingsRoute | null {
  if (hash !== PREFIX && !hash.startsWith(`${PREFIX}/`)) return null;
  // a finished connect lands with ?connected=… on the hash (ConnectionsPanel
  // reads it and takes it off)
  const [tab, focus] = hash.slice(PREFIX.length + 1).split("?")[0].split("/");
  return {
    tab: isTab(tab) ? tab : "athlete",
    focus: isTab(tab) && tab === "connections" && isConnection(focus) ? focus : null,
  };
}

export function settingsHash(tab: SettingsTab = "athlete", focus: ConnectionKey | null = null): string {
  return `${PREFIX}/${tab}${focus ? `/${focus}` : ""}`;
}

// True when the app itself pushed the settings entry, so the entry below it is
// the app: leaving can step back to it instead of pushing a new one (which
// would leave browser Back pointing at settings again). A deep link or a
// reload starts false, and leaving then pushes the plain address.
let openedInApp = false;

/** Open settings from anywhere in the app (a new history entry). */
export function openSettings(tab: SettingsTab = "athlete", focus: ConnectionKey | null = null): void {
  openedInApp = true;
  window.location.hash = settingsHash(tab, focus);
}

/**
 * The settings route, as AppBody renders it. `guard` is set by the page while
 * it holds unsaved edits: it returns true when leaving is fine (nothing to
 * lose, or the athlete agreed to lose it).
 */
export function useSettingsRoute() {
  const guard = useRef<(() => boolean) | null>(null);
  const [route, setRoute] = useState<SettingsRoute | null>(() =>
    typeof window === "undefined" ? null : parseSettingsHash(window.location.hash));
  const routeRef = useRef(route);
  // set by leave(): its own hashchange must not ask a second time
  const leaving = useRef(false);

  useEffect(() => {
    const onChange = () => {
      const next = parseSettingsHash(window.location.hash);
      const cur = routeRef.current;
      if (cur && !next && !leaving.current && guard.current && !guard.current()) {
        // stay: put the settings address back without firing hashchange
        history.pushState(null, "", settingsHash(cur.tab));
        return;
      }
      leaving.current = false;
      // a hand-edited settings address is an entry the app did not push:
      // stepping back from it would land on settings again
      if (!next || cur) openedInApp = false;
      routeRef.current = next;
      setRoute(next);
    };
    onChange();
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);

  /** Switch tabs in place (replaces the entry; no hashchange fires). */
  const selectTab = useCallback((tab: SettingsTab) => {
    // a save that settles after the athlete left must not reopen settings
    if (!routeRef.current) return;
    history.replaceState(null, "", settingsHash(tab));
    const next = { tab, focus: null };
    routeRef.current = next;
    setRoute(next);
  }, []);

  /** Leave settings from inside the app. False when the athlete chose to stay. */
  const leave = useCallback((): boolean => {
    if (!routeRef.current) return true;
    if (guard.current && !guard.current()) return false;
    leaving.current = true;
    if (openedInApp) history.back();
    else window.location.hash = "";
    return true;
  }, []);

  return { route, guard, selectTab, leave };
}
