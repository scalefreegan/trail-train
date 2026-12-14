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

/** Stop writing, and reload to start over as whoever is on record now. Not
    twice within a few seconds: a gate telling two tabs different people would
    have them wipe each other in turn for ever, so the second time a tab just
    stays stopped. */
function leave(): void {
  if (left) return;
  left = true;
  let recent = false;
  try {
    recent = Date.now() - Number(sessionStorage.getItem(RELOADED_AT_KEY)) < RELOAD_QUIET_MS;
    if (!recent) sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch { /* nothing to count with: storage is blocked, so no events come either */ }
  if (!recent) window.location.reload();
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

/** Run `render` once the browser is known to hold this person's data and no
    one else's: the gate is asked who is signed in first.
    - Someone else on record (or, with nobody on record, anyone but the owner,
      whose data predates the gate): wipe, then render.
    - No answer (offline, gate error): render what is here, wiping nothing.
    - 401: the fetch wrapper is on its way to sign-in; nothing renders unless
      that navigation never happens.
    A gate slower than `patienceMs` does not hold the app up (a race-day page
    on a poor connection must still open): it renders, so the last person's
    data can be on screen until the answer comes, and if that answer needs a
    wipe this tab stops writing and reloads. */
export function renderForPerson(render: () => void, patienceMs = 3000): void {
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
  const go = () => {
    if (rendered) return;
    rendered = true;
    render();
  };
  const timer = setTimeout(go, patienceMs);
  askMe().then(
    (me) => {
      clearTimeout(timer);
      const last = lastPerson();
      const stranger = last == null ? !me.owner : last !== me.email;
      // already on screen: the previous person's, and none of it may be saved
      if (stranger && rendered) leave();
      settledAs = me.email;
      if (stranger) wipeFor(me.email);
      else if (last !== me.email) {
        try { if (store) realSet.call(store, LAST_PERSON_KEY, me.email); } catch { /* not remembered */ }
      }
      go();
    },
    (e) => {
      if (status(e) === 401) return;
      clearTimeout(timer);
      go();
    },
  );
}
