import { askMe } from "./useGate";

/* ------------------------------------------------------------------ */
/*  Behind the gate every person shares one origin, so what the app    */
/*  keeps in the browser (coach chat, race drafts, offline copies,    */
/*  preferences) must not carry from one to the next. It is wiped on  */
/*  sign-out, and whenever someone other than the last person signed  */
/*  in here turns up (a session that expired or was removed).         */
/* ------------------------------------------------------------------ */

const LAST_PERSON_KEY = "trail-train.person";

const lastPerson = (): string | null => {
  try { return localStorage.getItem(LAST_PERSON_KEY); } catch { return null; }
};

/** Everything the app stored here, keeping only who it belonged to: another
    tab still open can write after this, and the next person must be told apart. */
export function wipeBrowserData(person: string | null = lastPerson()): void {
  try {
    localStorage.clear();
    if (person) localStorage.setItem(LAST_PERSON_KEY, person);
  } catch { /* storage blocked: nothing was kept either */ }
  try { sessionStorage.clear(); } catch { /* as above */ }
}

/** Ask who is signed in and wipe what belongs to anyone else. True if it did.
    With nobody on record, what is here is taken for the owner's own. */
async function settlePerson(): Promise<boolean> {
  const me = await askMe();
  const last = lastPerson();
  const stranger = last == null ? !me.owner : last !== me.email;
  if (stranger) wipeBrowserData(me.email);
  else try { localStorage.setItem(LAST_PERSON_KEY, me.email); } catch { /* not remembered */ }
  return stranger;
}

/** Run `render` once the storage is known to be this person's, so another's is
    never on screen. A gate slow to answer does not hold the app up: it renders,
    and reloads if the answer turns out to need a wipe. */
export function renderForPerson(render: () => void, patienceMs = 3000): void {
  let rendered = false;
  const go = () => {
    if (rendered) return;
    rendered = true;
    render();
  };
  const timer = setTimeout(go, patienceMs);
  settlePerson().then(
    (wiped) => {
      clearTimeout(timer);
      if (wiped && rendered) window.location.reload();
      else go();
    },
    // no answer to compare with: the fetch wrapper deals with a lost session
    () => { clearTimeout(timer); go(); },
  );
  // someone else signed in from another tab: what this one holds in memory is
  // the previous person's, and it must not write it back
  window.addEventListener("storage", (e) => {
    if (e.key === LAST_PERSON_KEY && e.oldValue && e.newValue && e.newValue !== e.oldValue) window.location.reload();
  });
}
