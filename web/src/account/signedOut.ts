import { isSignedOut, loginUrl } from "./gateContract";
import { goWithoutAsking, pageIsGoing } from "./leaving";
import { forgetNamed } from "./person";
import { injectedGated } from "./useGate";

/* ------------------------------------------------------------------ */
/*  A session that ends under an open page (expired, signed out in     */
/*  another tab, taken off the list) answers every request with 401    */
/*  {code: "signed_out"}. There is no one fetch helper to teach that,  */
/*  so window.fetch is wrapped once, here: the page goes to sign-in    */
/*  and comes back to the same place. Ungated, nothing answers that    */
/*  way and the wrapper does nothing.                                  */
/* ------------------------------------------------------------------ */

const realFetch = window.fetch.bind(window);
let leaving = false;

const target = (input: RequestInfo | URL): URL =>
  new URL(input instanceof Request ? input.url : String(input), window.location.href);

window.fetch = async (input, init) => {
  // a page on its way out (leaving.ts) sends no more writes: whatever they
  // carry was this page's person's, and the cookie may now be someone else's
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (pageIsGoing() && method !== "GET" && method !== "HEAD" && target(input).origin === window.location.origin) {
    throw new TypeError("This page has closed: someone else is signed in, or the session ended.");
  }
  const res = await realFetch(input, init);
  const url = new URL(res.url || target(input).href, window.location.href);
  if (res.status !== 401 || url.origin !== window.location.origin || leaving) return res;
  const body: unknown = await res.clone().json().catch(() => null);
  if (isSignedOut(res.status, body) && !leaving) {
    leaving = true;
    // Without asking: unsaved edits cannot be saved by a session that has
    // gone, and a "Leave site?" held here would keep this person's page up
    // for whoever signs in next on this browser.
    forgetNamed();
    goWithoutAsking(() => window.location.assign(loginUrl(window.location)));
  }
  return res;
};

/** Ask the gate whether this page's session still stands; when it does not,
    the wrapper above goes to sign-in. Behind the gate only; never throws. */
export function checkSession(): void {
  if (!injectedGated()) return;
  void fetch("/__gate/me").catch(() => { /* the gate itself is down: nothing to tell */ });
}

/* The gate also ends a session by closing what the page holds open (a person
   taken off the list): the HMR socket closes, and Vite then only polls for its
   server, which never answers a session that has gone — so an idle page kept
   the whole dashboard up until its next click. A closed socket asks instead.
   A backend restart closes it too; then the gate says the session stands and
   Vite reloads the page as usual. */
import.meta.hot?.on("vite:ws:disconnect", checkSession);
