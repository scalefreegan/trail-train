import { isSignedOut, loginUrl } from "./gateContract";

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

window.fetch = async (input, init) => {
  const res = await realFetch(input, init);
  const url = new URL(res.url || (input instanceof Request ? input.url : String(input)), window.location.href);
  if (res.status !== 401 || url.origin !== window.location.origin || leaving) return res;
  const body: unknown = await res.clone().json().catch(() => null);
  if (isSignedOut(res.status, body) && !leaving) {
    leaving = true;
    // if the athlete stays (unsaved edits), the next refused request asks again
    setTimeout(() => { leaving = false; }, 5000);
    window.location.assign(loginUrl(window.location));
  }
  return res;
};
