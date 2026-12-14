import type { Me } from "./gateContract";
import { goWithoutAsking, stopPage } from "./leaving";
import { askMe } from "./useGate";

/* ------------------------------------------------------------------ */
/*  Behind the gate every person shares one origin, so what the app    */
/*  keeps in the browser (coach chat, planner knobs, race-day         */
/*  position, drafts, offline copies, preferences) is the last        */
/*  person's. A sign-out keeps it: the same person back finds it all, */
/*  offline on race day included. It is wiped, before anything        */
/*  renders, when someone else turns up on this browser; every other  */
/*  tab still open stops writing at once and reloads, so none can     */
/*  save one person's data under the next.                            */
/* ------------------------------------------------------------------ */

const LAST_PERSON_KEY = "trail-train.person";
/** Per tab: when it last reloaded because the person changed. */
const RELOADED_AT_KEY = "trail-train.person-reloaded";
const RELOAD_QUIET_MS = 10_000;

// as the browser has them, before guardWrites puts its check in front
const realGet = Storage.prototype.getItem;
const realSet = Storage.prototype.setItem;
const realRemove = Storage.prototype.removeItem;

let store: Storage | null = null;
/** Whose data this tab holds: the gate's answer, or what was on record when
    the gate could not say. */
let settledAs: string | null = null;
/** Someone else's browser now: this tab writes nothing more. */
let left = false;

const lastPerson = (): string | null => {
  try { return store ? realGet.call(store, LAST_PERSON_KEY) : null; } catch { return null; }
};

/** Unmounts the app; set once it has rendered. */
let unmount: (() => void) | null = null;

/** Nothing of the previous person's stays on screen, or can be acted on,
    while the reload is on its way, or if it never comes: everything in the
    page is hidden at once (the app's sheets portal outside #root), then the
    app is unmounted, which also drops its own unload prompts. Not unmounted
    in this call: it can come from inside a render (a write to storage). */
function closeScreen(): void {
  try {
    const style = document.createElement("style");
    style.textContent = "body > :not(.person-left) { display: none !important; }";
    const note = document.createElement("p");
    note.className = "person-left";
    note.setAttribute("role", "status");
    note.style.cssText = "margin: 2rem; font: 1rem system-ui, sans-serif;";
    note.textContent = "Someone else signed in to Trail Train on this browser, so this page closed. Reload it to carry on.";
    document.head.append(style);
    document.body.append(note);
  } catch { /* no document to hide */ }
  setTimeout(() => {
    try { unmount?.(); } catch { /* gone already */ }
    unmount = null;
  }, 0);
}

/** Stop writing, close the screen, and reload to start over as whoever is on
    record now, with no "Leave site?" in the way. Not twice within a few
    seconds: a gate telling two tabs different people would have them wipe
    each other in turn for ever, so the second time a tab just stays closed. */
function leave(): void {
  if (left) return;
  left = true;
  stopPage();
  closeScreen();
  let recent = false;
  try {
    recent = Date.now() - Number(sessionStorage.getItem(RELOADED_AT_KEY)) < RELOAD_QUIET_MS;
    if (!recent) sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch { /* nothing to count with: storage is blocked, so no events come either */ }
  if (!recent) goWithoutAsking(() => window.location.reload());
}

/** Every write to localStorage from here on goes through only while this tab's
    person is still the one on record. Checked on the write itself, so it holds
    before the storage event below has even reached this tab. */
function guardWrites(): void {
  const ours = (s: Storage): boolean => {
    if (s !== store) return true;
    if (!left && lastPerson() === settledAs) return true;
    leave();
    return false;
  };
  Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
    if (ours(this)) realSet.call(this, key, value);
  };
  Storage.prototype.removeItem = function (this: Storage, key: string) {
    if (ours(this)) realRemove.call(this, key);
  };
}

/** Everything stored here goes. Who it now belongs to is written first, so
    every other tab's writes stop from that moment. */
function wipeFor(person: string): void {
  if (store) {
    try {
      realSet.call(store, LAST_PERSON_KEY, person);
      const doomed: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k !== null && k !== LAST_PERSON_KEY) doomed.push(k);
      }
      for (const k of doomed) realRemove.call(store, k);
    } catch { /* storage blocked: nothing was kept either */ }
  }
  try {
    const reloadedAt = sessionStorage.getItem(RELOADED_AT_KEY);
    sessionStorage.clear();
    if (reloadedAt) sessionStorage.setItem(RELOADED_AT_KEY, reloadedAt);
  } catch { /* as above */ }
}

const status = (e: unknown) => (e as { status?: unknown } | null)?.status;

/** Between asks while the gate has given no answer: soon at first, then every
    half minute for as long as it takes. */
const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15_000, 30_000];

/** Run `render` once the browser is known to hold this person's data and no
    one else's: the gate is asked who is signed in first.
    - Someone else on record (or, with nobody on record, anyone but the owner,
      whose data predates the gate): wipe, then render.
    - 401: the fetch wrapper is on its way to sign-in; nothing renders unless
      that navigation never happens.
    - No answer: asked again, and again, until one comes (at once when the
      browser is back online or the tab is shown again). When the request
      never reached the gate (offline), nothing from the server can be on
      screen either, so what is here renders at once: a race-day page opens
      with no signal. A gate that answers with an error is waited for as a slow
      one is.
    A gate slower than `patienceMs` does not hold the app up (a race-day page
    on a poor connection must still open): it renders, so the last person's
    data can be on screen until the answer comes, and if that answer needs a
    wipe the screen closes at once, this tab stops writing, and it reloads.
    A page the browser brings back from its back/forward cache shows nothing
    until it has been asked about again: someone else may have signed in, or
    this session ended, while it was away. */
export function renderForPerson(render: () => (() => void) | void, patienceMs = 3000): void {
  try { store = window.localStorage; } catch { store = null; }
  settledAs = lastPerson();
  guardWrites();
  // another tab put someone else on record (or cleared everything): what this
  // one holds in memory is no longer theirs
  window.addEventListener("storage", (e) => {
    if (e.storageArea !== store) return;
    if (e.key === null || (e.key === LAST_PERSON_KEY && e.newValue !== settledAs)) leave();
  });

  let rendered = false;
  /** The gate has named this tab's person since the page (re)appeared. */
  let named = false;
  const go = () => {
    if (rendered) return;
    rendered = true;
    unmount = render() ?? null;
  };
  /** Shows whatever is held back: the first render, or a page back from the cache. */
  const show = () => {
    clearTimeout(patience);
    go();
    holdScreen(false);
  };
  let patience = setTimeout(show, patienceMs);

  const settle = (me: Me) => {
    named = true;
    const last = lastPerson();
    const stranger = last == null ? !me.owner : last !== me.email;
    // already on screen: the previous person's, and none of it may be saved
    if (stranger && rendered) leave();
    settledAs = me.email;
    if (stranger) wipeFor(me.email);
    else if (last !== me.email) {
      try { if (store) realSet.call(store, LAST_PERSON_KEY, me.email); } catch { /* not remembered */ }
    }
    if (!left) show();
  };

  let tries = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let asking = false;
  const ask = () => {
    if (left || asking) return;
    clearTimeout(retry);
    asking = true;
    askMe().then(
      (me) => { asking = false; settle(me); },
      (e) => {
        asking = false;
        if (status(e) === 401) return;
        if (status(e) === undefined) show();
        retry = setTimeout(ask, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]);
      },
    );
  };
  const askNow = () => {
    if (named) return;
    tries = 0;
    ask();
  };
  ask();
  window.addEventListener("online", askNow);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") askNow();
  });

  // Into the back/forward cache hidden, so that what it shows if it comes
  // back is nothing at all until the gate has said who is here now.
  window.addEventListener("pagehide", (e) => {
    if (e.persisted && !left) holdScreen(true);
  });
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted || left) return;
    // someone else went on record while this page was in the cache
    if (lastPerson() !== settledAs) {
      leave();
      return;
    }
    named = false;
    holdScreen(true);
    clearTimeout(patience);
    patience = setTimeout(show, patienceMs);
    askNow();
  });
}

/** Everything in the page hidden, or shown again: a page back from the
    back/forward cache waits for the gate before anyone sees it. */
function holdScreen(hold: boolean): void {
  try {
    const id = "person-hold";
    const held = document.getElementById(id);
    if (!hold) { held?.remove(); return; }
    if (held) return;
    const style = document.createElement("style");
    style.id = id;
    style.textContent = "body > * { visibility: hidden !important; }";
    document.head.append(style);
  } catch { /* no document to hide */ }
}
