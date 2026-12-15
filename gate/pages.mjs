// The gate's own pages: sign-in, "invite-only", "starting your app", and
// "not set up yet" for a Connect button the owner has no app credentials for.
// Static HTML strings, no framework — they are four screens, and the
// sign-in page in particular should load in one round trip before Google's
// script does. Styling lives in public/gate.css and behaviour in
// public/login.js, so the Content-Security-Policy can forbid inline script
// and style outright. The one exception is the starting page's reload, a line
// allowed by its hash: it must not depend on a second request.

import { createHash } from 'node:crypto'

/** Escape for HTML text and double-quoted attribute values. */
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const FONTS = 'https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500..700&family=Archivo:wght@400;500&display=swap'

/**
 * The sign-in page's policy. Google's own list for the Sign In With Google
 * button (developers.google.com/identity/gsi/web/guides/get-google-api-clientid,
 * "Content Security Policy"), the app's two web fonts, and 'self' for the
 * gate's script, stylesheet and the POST back.
 *
 * One addition Google's list leaves out: style-src 'unsafe-inline'. The gsi
 * client sets inline styles on the elements it inserts, and without this a
 * real browser logs four CSP violations and lays the button out wrong
 * (checked in Chromium, 2026-12-13). Hashes would pin whatever Google ships
 * this month. Inline STYLE cannot run code; script-src stays strict, with
 * nothing inline.
 */
export const LOGIN_CSP = [
  "default-src 'none'",
  "script-src 'self' https://accounts.google.com/gsi/client",
  "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  'frame-src https://accounts.google.com/gsi/',
  "connect-src 'self' https://accounts.google.com/gsi/",
  "img-src 'self' data: https://*.googleusercontent.com",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

/** The other gate pages: no script at all. */
export const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'self' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "img-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

/* The starting page reloads itself from script, not <meta refresh>: a refresh
 * to the current URL with a #fragment (#/race-day) is a same-document
 * navigation to a browser, which then never asks again. location.reload()
 * does, and keeps the fragment. */
const RELOAD = 'setTimeout(function () { location.reload() }, 2000)'
export const STARTING_CSP = `${PAGE_CSP}; script-src 'sha256-${createHash('sha256').update(RELOAD).digest('base64')}'`

function shell({ title, body, script = '', head = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<link rel="icon" type="image/svg+xml" href="/__gate/favicon.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="${FONTS}">
<link rel="stylesheet" href="/__gate/gate.css">
${head}</head>
<body>
<main class="card">
<p class="mark"><img src="/__gate/favicon.svg" alt="" width="28" height="28"> Trail Train</p>
${body}
</main>
${script}</body>
</html>
`
}

/**
 * The sign-in page. The nonce was just set as its tt_nonce_* cookie; the same
 * value goes to Google through `initialize`, comes back inside the ID token,
 * and the POST is only accepted if the two match.
 */
export function loginPage({ clientId, nonce, next }) {
  return shell({
    title: 'Sign in · Trail Train',
    body: `<h1>Sign in</h1>
<p class="lede">This Trail Train is private. Sign in with the Google account its owner invited.</p>
<div id="google" class="google" data-client-id="${esc(clientId)}" data-nonce="${esc(nonce)}" data-next="${esc(next)}"></div>
<p id="status" class="status" role="status" hidden></p>
<noscript><p class="status">Sign-in needs JavaScript (Google's button runs on it).</p></noscript>`,
    script: '<script src="/__gate/login.js" defer></script>\n',
  })
}

/** Signed in with Google, but not on the list. No account was created. */
export function notInvitedPage() {
  return shell({
    title: 'Invite-only · Trail Train',
    body: `<h1>Invite-only</h1>
<p class="lede">This Trail Train is invite-only — ask its owner for access.</p>
<p>Nothing was saved about you: no account is made until you are on the list.</p>
<p><a class="button" href="/__gate/login">Try another Google account</a></p>`,
  })
}

/** A second Google account signed in with an address that is already
 *  linked to another one (store.mjs, pinOf). */
export function alreadyLinkedPage() {
  return shell({
    title: 'Already linked · Trail Train',
    body: `<h1>Already linked</h1>
<p class="lede">This email is already linked to another Google account — ask the owner of this Trail Train.</p>
<p>Each address signs in with the Google account that first used it here, and no second account was made for it.</p>
<p><a class="button" href="/__gate/login">Try another Google account</a></p>`,
  })
}

/**
 * Shown while the person's own app process boots; refreshes itself.
 * `problem` (the owner's page only, after a while) is the supervisor's last
 * error and the backend's log file. `url` is the request's path, for the
 * no-script fallback (the server never sees a fragment; without script the
 * app could not use one).
 * @param {{url?: string, slow?: boolean, problem?: {error: string|null, log: string|null} | null}} [o]
 */
export function startingPage({ url = '/', slow = false, problem = null } = {}) {
  const why = problem
    ? `<div class="problem" role="status">
<p>${problem.error
      ? `It is not up yet because: <code>${esc(problem.error)}</code>`
      : 'Nothing has gone wrong yet — it is still booting.'}</p>
${problem.log ? `<p>Its log: <code>${esc(problem.log)}</code></p>\n` : ''}</div>
`
    : ''
  return shell({
    title: 'Starting · Trail Train',
    head: `<noscript><meta http-equiv="refresh" content="2;url=${esc(url)}"></noscript>\n`,
    script: `<script>${RELOAD}</script>\n`,
    body: `<h1>Starting your app…</h1>
<p class="lede">${slow
      ? 'This is taking longer than usual. The page keeps trying on its own.'
      : 'Your Trail Train is waking up. This page reloads by itself in a moment.'}</p>
${why}<p class="pulse" aria-hidden="true"><span></span><span></span><span></span></p>`,
  })
}

/**
 * Connect was pressed, but the owner has not set this provider up: their
 * machine-level file has no app credentials. Names the file either way. The
 * owner can fix it, and anyone else can tell the owner exactly what is
 * missing.
 * @param {{name: string, svc: string, owner: boolean,
 *   problem: {file: string, problem: string, env?: string[]}}} p
 */
export function connectUnavailablePage({ name, svc, owner, problem }) {
  const where = `<code>${esc(problem.file)}</code> ${esc(problem.problem)}`
  const env = problem.env?.length
    ? ` (or set ${problem.env.map((k) => `<code>${esc(k)}</code>`).join(' and ')} where the gate runs)`
    : ''
  return shell({
    title: `${name} is not set up · Trail Train`,
    body: `<h1>${esc(name)} is not set up yet</h1>
<p class="lede">${owner
      ? `Connecting needs this Trail Train's own ${esc(name)} app credentials, and ${where}.`
      : `This Trail Train's owner has not set ${esc(name)} up yet — ask them to. (On their Mac, ${where}.)`}</p>
${owner ? `<p>Put the app's <code>clientId</code> and <code>clientSecret</code> there${env}, then try again.</p>\n` : ''}<p><a class="button" href="/#/settings/connections/${esc(svc)}">Back to settings</a></p>`,
  })
}
