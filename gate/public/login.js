// The sign-in page's one job: show Google's button, and hand the ID token it
// returns to the gate. The gate does all the checking (gate/google.mjs); this
// script only relays and reports.
//
// The client id, the nonce and where to go next arrive as data attributes on
// the button's box, written by the server — so the page needs no inline
// script and the Content-Security-Policy can forbid it.
//
// No One Tap and no auto-select: after "sign out" the page must not sign the
// same person straight back in, and a session lasts 30 days of use anyway.

;(function () {
  'use strict'
  var box = document.getElementById('google')
  var status = document.getElementById('status')
  if (!box) return
  var clientId = box.dataset.clientId
  var nonce = box.dataset.nonce
  var next = box.dataset.next || '/'
  // A browser never sends the #fragment, so a signed-out visit to
  // /#/settings/connections reached the gate as "/", and `next` says "/". The
  // fragment is still on this page's own address (a redirect keeps it), so
  // it goes back on here. The gate checks the result like any other `next`
  // (gate/http-util.mjs safeNext): a path on this site, or "/".
  if (window.location.hash && next.indexOf('#') < 0) next += window.location.hash

  function say(msg) {
    status.textContent = msg || ''
    status.hidden = !msg
  }

  function loadGoogle() {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script')
      s.src = 'https://accounts.google.com/gsi/client'
      s.async = true
      s.onload = function () {
        if (window.google && window.google.accounts && window.google.accounts.id) resolve(window.google.accounts.id)
        else reject(new Error("Google's sign-in did not load."))
      }
      s.onerror = function () { reject(new Error("Google's sign-in did not load. Check the connection, then reload this page.")) }
      document.head.appendChild(s)
    })
  }

  function onCredential(r) {
    if (!r || !r.credential) return say('Google did not sign you in. Try again.')
    say('Signing you in…')
    fetch('/__gate/google', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential: r.credential, next: next }),
    }).then(function (res) {
      return res.json().catch(function () { return {} }).then(function (body) {
        if (res.ok) {
          // The app's first load after this must not show anything this
          // browser kept from whoever used it before until the gate has
          // named who signed in, however slow that answer is
          // (web/src/account/person.ts reads this, once).
          try { window.sessionStorage.setItem('trail-train.signed-in', '1') } catch (e) { /* storage blocked: nothing kept to show either */ }
          return window.location.replace(body.next || '/')
        }
        if (body.code === 'not_invited') return window.location.replace('/__gate/not-invited')
        if (body.code === 'email_taken') return window.location.replace('/__gate/already-linked')
        say(body.error || 'Sign-in did not work. Try again.')
      })
    }, function () {
      say('Could not reach Trail Train. Check the connection and try again.')
    })
  }

  loadGoogle().then(function (id) {
    id.initialize({
      client_id: clientId,
      nonce: nonce,
      ux_mode: 'popup',
      callback: onCredential,
      auto_select: false,
      itp_support: true,
    })
    id.renderButton(box, {
      type: 'standard',
      theme: 'filled_black',
      size: 'large',
      shape: 'pill',
      text: 'signin_with',
      logo_alignment: 'left',
      width: Math.min(320, box.clientWidth || 320),
    })
  }, function (e) { say(e.message) })
})()
