/* ------------------------------------------------------------------ */
/*  A page that has to go goes without asking: someone else is signed  */
/*  in on this browser now (person.ts), or this person's session       */
/*  ended (signedOut.ts). A "Leave site?" prompt there (Settings with  */
/*  unsaved edits) would hold one person's page open, its Save live,   */
/*  for whoever uses the browser next, and every request it sent       */
/*  would carry their cookie to their backend.                         */
/* ------------------------------------------------------------------ */

let going = false;

/** True once this page is on its way out, or stopped for good: nothing on it
    may ask to stay, and nothing more of it is sent. */
export const pageIsGoing = (): boolean => going;

/** This page is done: no unload prompt, and no more writes from it. */
export function stopPage(): void {
  going = true;
}

/** Navigate (or reload) with no unload prompt in the way. */
export function goWithoutAsking(go: () => void): void {
  going = true;
  go();
}

// A capture listener on window runs before every other beforeunload listener
// there, whoever added it and whenever, so none of them gets to ask.
window.addEventListener("beforeunload", (e) => {
  if (going) e.stopImmediatePropagation();
}, { capture: true });

// A page that went is over. If the browser keeps it in its back/forward cache
// and Back brings it back, it shows nothing and starts over instead.
window.addEventListener("pagehide", (e) => {
  if (!going || !e.persisted) return;
  const style = document.createElement("style");
  style.textContent = "body > * { visibility: hidden !important; }";
  document.head.append(style);
});
window.addEventListener("pageshow", (e) => {
  if (going && e.persisted) window.location.reload();
});
