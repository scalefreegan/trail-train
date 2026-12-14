import fs from 'node:fs/promises'
import path from 'node:path'
import { chromium, type BrowserContext } from '@playwright/test'
import { test, expect, MM, type Page } from './trail-train'
import { makeProjectRoot, startServer } from './launch.mjs'

/**
 * Behind the gate one browser can be used by several people in turn. What it
 * holds (coach chat, planner knobs, race-day position, drafts) stays through a
 * sign-out for the same person coming back, and is wiped, in every open tab,
 * when someone else signs in (web/src/account/person.ts).
 *
 * The gate is stood in for per browser context, as the real one is per
 * session cookie: every tab is told the same person, until that changes.
 */

let base = ''
let root = ''
let stop: () => Promise<void> = async () => {}

test.beforeAll(async () => {
  root = await makeProjectRoot()
  const server = await startServer({ root, extraEnv: { TRAIL_GATED: '1' } })
  base = server.baseURL
  stop = server.stop
})
test.afterAll(async () => {
  await stop()
  await fs.rm(root, { recursive: true, force: true })
})

const A = 'fixui-a@example.com'
const B = 'fixui-b@example.com'
const PRIVATE = 'fixui private question'
const chat = JSON.stringify([{ role: 'user', content: `${PRIVATE} about my knee` }])

/** `meDelayMs`: how long the gate takes to say who is signed in (a phone on
    a weak tailnet link). */
type Gate = { person: string | null; owner: boolean; meDelayMs?: number }

async function standInGate(context: BrowserContext, person: string | null, owner = false): Promise<Gate> {
  const gate: Gate = { person, owner }
  await context.route('**/__gate/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/__gate/me') {
      if (gate.meDelayMs) await new Promise((r) => setTimeout(r, gate.meDelayMs))
      return gate.person
        ? route.fulfill({ json: { email: gate.person, owner: gate.owner, dailyAgentRuns: 10 } })
        : route.fulfill({ status: 401, json: { code: 'signed_out', error: 'Sign in to Trail Train.' } })
    }
    if (path === '/__gate/logout') {
      gate.person = null
      return route.fulfill({ json: { ok: true } })
    }
    if (path === '/__gate/login') return route.fulfill({ contentType: 'text/html', body: '<h1>fixui sign in</h1>' })
    return route.fulfill({
      json: Object.fromEntries(['strava', 'oura', 'google'].map((s) => [s, { connected: false, available: true }])),
    })
  })
  // nothing here may reach a real coach
  await context.route('**/api/chat', (route) => route.abort())
  return gate
}

/** What the browser holds already, put there from a page that is not the app,
    so nothing puts it back after a wipe. */
async function seed(context: BrowserContext, entries: Record<string, string>) {
  const p = await context.newPage()
  await p.goto(`${base}/favicon.svg`)
  await p.evaluate((e) => { for (const [k, v] of Object.entries(e)) localStorage.setItem(k, v) }, entries)
  await p.close()
}

const storage = (page: Page) => page.evaluate(() => ({ ...localStorage }) as Record<string, string>)
const pick = (all: Record<string, string>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, all[k]]))

async function openCoach(page: Page) {
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  await expect(page.locator('#coach-input')).toBeVisible()
}

/** Whether `phrase` ever reached the page, not only whether it is there at the end. */
async function recordEver(page: Page, phrase: string) {
  await page.addInitScript((p) => {
    const seen: string[] = []
    Object.assign(window, { fixuiEver: seen })
    new MutationObserver(() => {
      if (document.body?.textContent?.includes(p)) seen.push(p)
    }).observe(document, { subtree: true, childList: true, characterData: true })
  }, phrase)
}
const ever = (page: Page) => page.evaluate(() => (window as unknown as { fixuiEver: string[] }).fixuiEver)

/** Load counts, once none has changed for `quietMs`. */
async function whenStill(read: () => number[], quietMs = 4000, timeoutMs = 30_000): Promise<number[]> {
  const start = Date.now()
  let last = JSON.stringify(read())
  let since = Date.now()
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 250))
    const now = JSON.stringify(read())
    if (now !== last) { last = now; since = Date.now() }
    else if (Date.now() - since >= quietMs) return read()
  }
  throw new Error(`the tabs were still reloading after ${timeoutMs} ms: ${last}`)
}

test('signing out keeps what the browser holds, and the same person signing back in finds it all', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  const kept = [
    'trail-train.person', 'coach-chat', 'units', 'bc.newRaceDraft',
    `race.${MM.slug}.goal_h`, `race.${MM.slug}.raceday_hold`, `race.${MM.slug}.raceday_mi`,
  ]
  await seed(context, {
    'trail-train.person': A, 'coach-chat': chat, units: 'imperial', 'bc.newRaceDraft': '{"notes":"fixui"}',
    [`race.${MM.slug}.goal_h`]: '27', [`race.${MM.slug}.raceday_hold`]: '1', [`race.${MM.slug}.raceday_mi`]: '42.5',
  })
  await page.goto(`${base}/#/settings/athlete`)
  const account = page.getByRole('region', { name: 'account' })
  await expect(account).toContainText(A)
  const before = pick(await storage(page), kept)
  expect(Object.values(before)).not.toContain(undefined)

  await account.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(`${base}/__gate/login`)
  expect(pick(await storage(page), kept)).toEqual(before)

  gate.person = A
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()
  expect(pick(await storage(page), kept)).toEqual(before)
})

test('someone else signing in wipes the browser before anything shows, and the tab left open follows', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat, units: 'imperial', 'bc.newRaceDraft': '{"notes":"fixui"}' })
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()

  // a's session ends and b signs in on this browser, in a second tab, while
  // the first is still open with a's coach thread on screen
  gate.person = B
  const reloaded = page.waitForEvent('load')
  const second = await context.newPage()
  await recordEver(second, PRIVATE)
  await second.goto(`${base}/`)
  await openCoach(second)
  await reloaded
  await openCoach(page)

  expect(await ever(second)).toEqual([])
  for (const tab of [page, second]) await expect(tab.getByText(PRIVATE)).toHaveCount(0)
  const left = await storage(second)
  expect(left['trail-train.person']).toBe(B)
  expect(left['coach-chat'] ?? '').not.toContain(PRIVATE)
  expect(Object.keys(left)).not.toContain('units')
  expect(Object.keys(left)).not.toContain('bc.newRaceDraft')

  // b, coming back to the second tab, finds none of a's thread
  await second.reload()
  await openCoach(second)
  await expect(second.getByText(PRIVATE)).toHaveCount(0)
})

test('a gate that tells two tabs different people cannot have them reload each other for ever, and the tab left behind saves nothing', async ({ page, context }) => {
  await standInGate(context, A)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  const second = await context.newPage()
  await second.route('**/__gate/me', (route) => route.fulfill({ json: { email: B, owner: false, dailyAgentRuns: 10 } }))
  const loads = [0, 0]
  page.on('load', () => { loads[0]++ })
  second.on('load', () => { loads[1]++ })

  await page.goto(`${base}/`)
  await expect(page.getByRole('tablist', { name: 'view' })).toBeVisible()
  await second.goto(`${base}/`)
  const still = await whenStill(() => [...loads])
  expect(still[0], 'the tab left open did not reload for the person who signed in after it').toBeGreaterThanOrEqual(2)
  for (const n of still) expect(n).toBeLessThanOrEqual(3)

  // whichever tab was told someone other than the one now on record writes nothing
  const onRecord = await second.evaluate(() => localStorage.getItem('trail-train.person'))
  const behind = onRecord === B ? page : second
  const wrote = await behind.evaluate(() => {
    localStorage.setItem('fixui-stale', 'x')
    return localStorage.getItem('fixui-stale')
  })
  expect(wrote).toBeNull()
})

test('a gate that cannot be reached wipes nothing, and a lost session goes to sign-in with everything kept', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  // a's own tab, named by the gate once
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()

  // offline (race day, no signal): the gate's own endpoint is out of reach,
  // and this tab, which the gate named a before, still opens on a's data
  await page.route('**/__gate/me', (route) => route.abort('internetdisconnected'))
  await page.reload()
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()
  await page.unroute('**/__gate/me')

  // the session goes: sign-in, with everything kept for a coming back
  gate.person = null
  await page.goto(`${base}/`)
  await expect(page).toHaveURL(`${base}/__gate/login?next=%2F`)
  expect(pick(await storage(page), ['trail-train.person', 'coach-chat'])).toEqual({ 'trail-train.person': A, 'coach-chat': chat })

  // and once a session has ended in this tab, no answer is no longer enough
  // to show what is kept: whoever signs in next may not be a
  await page.route('**/__gate/me', (route) => route.abort('internetdisconnected'))
  await recordEver(page, PRIVATE)
  await page.goto(`${base}/`)
  await expect(page.getByRole('status').filter({ hasText: 'Could not check who is signed in' })).toBeVisible()
  expect(await ever(page)).toEqual([])
})

test('someone else\'s stored data is wiped before it can be shown', async ({ page, context }) => {
  await standInGate(context, B)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat, 'bc.newRaceDraft': '{"notes":"fixui"}' })
  await recordEver(page, PRIVATE)
  await page.goto(`${base}/`)
  await openCoach(page)
  expect(await ever(page)).toEqual([])
  const left = await storage(page)
  expect(Object.keys(left)).not.toContain('bc.newRaceDraft')
  expect(left['trail-train.person']).toBe(B)
})

test('with nobody on record, the owner keeps what is here and anyone else has it wiped', async ({ page, context }) => {
  await standInGate(context, A, true)
  await seed(context, { 'coach-chat': chat })
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()

  const other = await context.browser()!.newContext()
  try {
    await standInGate(other, B)
    await seed(other, { 'coach-chat': chat })
    const fresh = await other.newPage()
    await fresh.goto(`${base}/`)
    await openCoach(fresh)
    await expect(fresh.getByText(PRIVATE)).toHaveCount(0)
  } finally {
    await other.close()
  }
})

/* ---- a page that has to go goes, whatever it holds unsaved ---- */

const STALE = 'fixui-stale-edit'

/** Settings → Athlete with an edit not yet saved, typed (so the page has the
    user activation a "Leave site?" prompt needs), and every dialog dismissed:
    "stay on this page", as someone keeping the page would answer. */
async function unsavedSettings(page: Page, dialogs: string[]) {
  page.on('dialog', (d) => { dialogs.push(d.type()); void d.dismiss() })
  await page.goto(`${base}/#/settings/athlete`)
  const settings = page.getByRole('region', { name: 'Settings', exact: true })
  await settings.getByLabel('weekly rest day').click()
  await page.keyboard.type(STALE)
  await expect(page.getByRole('tab', { name: 'Athlete · unsaved' })).toBeVisible()
}

test('someone else signing in takes a tab with unsaved settings down at once: no prompt holds it, nothing of it is shown or saved', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  await seed(context, { 'trail-train.person': A })
  const dialogs: string[] = []
  await unsavedSettings(page, dialogs)
  const puts: string[] = []
  context.on('request', (r) => { if (r.method() !== 'GET' && r.url().includes('/api/')) puts.push(`${r.method()} ${r.url()}`) })

  gate.person = B
  const reloaded = page.waitForEvent('load', { timeout: 8000 })
  const second = await context.newPage()
  await second.goto(`${base}/`)
  await expect(second.getByRole('tablist', { name: 'view' })).toBeVisible()
  await reloaded
  await expect(page.getByRole('region', { name: 'Settings', exact: true })).toBeVisible()

  expect(dialogs, 'a "Leave site?" prompt held the previous person\'s page').toEqual([])
  await expect(page.getByLabel('weekly rest day')).not.toHaveValue(new RegExp(STALE))
  await expect(page.getByRole('tab', { name: 'Athlete · unsaved' })).toHaveCount(0)
  expect(puts).toEqual([])
})

test('a session that ends under unsaved settings goes to sign-in without a prompt that would keep the page up', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  await seed(context, { 'trail-train.person': A })
  const dialogs: string[] = []
  await unsavedSettings(page, dialogs)

  // the gate ends the session; the page's next request (here, the check a
  // closed HMR socket makes) is told so
  gate.person = null
  await page.evaluate(() => { void fetch('/__gate/me') })
  await expect(page).toHaveURL(/\/__gate\/login\?next=/)
  expect(dialogs).toEqual([])
})

test('a gate that answers with an error is asked again, and its answer comes before anything of the last person is shown', async ({ page, context }) => {
  await standInGate(context, B)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  let failures = 0
  await page.route('**/__gate/me', (route) => {
    if (failures < 2) { failures++; return route.fulfill({ status: 502, body: 'bad gateway' }) }
    return route.fallback()
  })
  await recordEver(page, PRIVATE)
  await page.goto(`${base}/`)
  await openCoach(page)
  expect(failures).toBe(2)
  expect(await ever(page)).toEqual([])
  const left = await storage(page)
  expect(left['trail-train.person']).toBe(B)
  expect(left['coach-chat'] ?? '').not.toContain(PRIVATE)
})

test('offline, a tab the gate named a before opens on a\'s page; when the gate is reached and names someone else, it closes and is wiped', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  await page.goto(`${base}/`)
  await openCoach(page)
  let offline = true
  await page.route('**/__gate/me', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))
  await page.reload()
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()

  gate.person = B
  offline = false
  await expect(page.getByText(PRIVATE)).toBeHidden({ timeout: 8000 })
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toHaveCount(0)
  const left = await storage(page)
  expect(left['trail-train.person']).toBe(B)
  expect(left['coach-chat'] ?? '').not.toContain(PRIVATE)
})

/* ---- what shows before the gate has said who is here ---- */

const checking = (page: Page) => page.getByRole('status').filter({ hasText: 'Checking who is signed in' })

test('right after a sign-in, a slow gate shows nothing of the last person\'s, however long it takes, and then wipes it', async ({ page, context }) => {
  const gate = await standInGate(context, B)
  gate.meDelayMs = 6000
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  // The real sign-in page script (gate/public/login.js), with Google stood in:
  // it signs b in and sends the tab on into the app, as the gate's page does.
  await context.route('**/__gate/login.js', (route) => route.fulfill({
    contentType: 'text/javascript', path: path.join(import.meta.dirname, '..', '..', 'gate', 'public', 'login.js'),
  }))
  await context.route('https://accounts.google.com/gsi/client', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: 'window.google = { accounts: { id: { initialize: (o) => { window.signInWith = o.callback }, renderButton: () => {} } } }',
  }))
  await page.route(`${base}/__gate/login`, (route) => route.fulfill({
    contentType: 'text/html',
    body: '<p id="status" hidden></p><div id="google" data-client-id="cid" data-nonce="n" data-next="/"></div><script src="/__gate/login.js"></script>',
  }))
  await page.route('**/__gate/google', (route) => route.fulfill({ json: { ok: true, next: '/' } }))
  await recordEver(page, PRIVATE)
  await page.goto(`${base}/__gate/login`)
  await page.waitForFunction(() => typeof (window as unknown as { signInWith?: unknown }).signInWith === 'function')
  await page.evaluate(() => (window as unknown as { signInWith: (r: { credential: string }) => void }).signInWith({ credential: 'token' }))
  await expect(page).toHaveURL(`${base}/`)

  // past the 3 s the app waits for a slow gate elsewhere: still only a word
  await expect(checking(page)).toBeVisible()
  await page.waitForTimeout(3500)
  await expect(page.getByRole('tablist', { name: 'view' })).toHaveCount(0)
  // then the gate names b, and b's app opens on nothing of a's
  await openCoach(page)
  await expect(checking(page)).toHaveCount(0)
  expect(await ever(page)).toEqual([])
  const left = await storage(page)
  expect(left['trail-train.person']).toBe(B)
  expect(left['coach-chat'] ?? '').not.toContain(PRIVATE)
})

test('a tab the gate has not named anyone in shows nothing stored while the gate is slow, with or without a sign-in', async ({ page, context }) => {
  const gate = await standInGate(context, B)
  gate.meDelayMs = 6000
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  await recordEver(page, PRIVATE)
  await page.goto(`${base}/`)
  await expect(checking(page)).toBeVisible()
  await openCoach(page)
  expect(await ever(page)).toEqual([])
  expect((await storage(page))['trail-train.person']).toBe(B)
})

test('a tab the gate named a in opens on a\'s page after a few seconds of a slow gate, as on race day with a weak signal', async ({ page, context }) => {
  const gate = await standInGate(context, A)
  await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
  await page.goto(`${base}/`)
  await openCoach(page)
  gate.meDelayMs = 15_000
  await page.reload()
  await openCoach(page)
  await expect(page.getByText(PRIVATE)).toBeVisible()
})

/** A browser that keeps pages in its back/forward cache, as Chrome does:
    Playwright's own headless shell never does, and it turns the cache off. */
async function bfcacheBrowser() {
  return chromium.launch({ channel: 'chromium', ignoreDefaultArgs: ['--disable-back-forward-cache'] })
}

/** What a page shows the moment it is back from the cache, before any of its
    own code has run (this listener is added first): said on the console, as
    the page may reload at once. */
async function recordRestored(page: Page, phrase: string): Promise<() => Promise<{ shown: boolean }>> {
  await page.addInitScript((p) => {
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted) return
      const shown = [...document.querySelectorAll('body *')].some((el) =>
        el.children.length === 0 && el.textContent?.includes(p) && el.checkVisibility({ visibilityProperty: true }))
      console.log(`fixui-restored ${JSON.stringify({ shown })}`)
    })
  }, phrase)
  const said = new Promise<{ shown: boolean }>((resolve) => {
    page.on('console', (m) => {
      if (m.text().startsWith('fixui-restored ')) resolve(JSON.parse(m.text().slice('fixui-restored '.length)))
    })
  })
  return () => Promise.race([
    said,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the page did not come back from the back/forward cache')), 5000)),
  ])
}

test('Back to a page kept in the browser\'s cache after someone else signed in shows none of it', async () => {
  const browser = await bfcacheBrowser()
  try {
    const context = await browser.newContext()
    const gate = await standInGate(context, A)
    await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
    const page = await context.newPage()
    const restored = await recordRestored(page, PRIVATE)
    await page.goto(`${base}/`)
    await openCoach(page)
    await expect(page.getByText(PRIVATE)).toBeVisible()

    // the tab goes elsewhere; someone else signs in on this browser meanwhile
    await page.goto(`${base}/favicon.svg`)
    gate.person = B
    const second = await context.newPage()
    await second.goto(`${base}/`)
    await expect(second.getByRole('tablist', { name: 'view' })).toBeVisible()

    // (history.back, not goBack: Playwright waits for a load a restore never fires)
    await page.evaluate(() => history.back())
    expect(await restored()).toEqual({ shown: false })
    await openCoach(page)
    await expect(page.getByText(PRIVATE)).toHaveCount(0)
  } finally {
    await browser.close()
  }
})

test('Back to a page kept in the browser\'s cache after the session ended shows none of it before sign-in', async () => {
  const browser = await bfcacheBrowser()
  try {
    const context = await browser.newContext()
    const gate = await standInGate(context, A)
    await seed(context, { 'trail-train.person': A, 'coach-chat': chat })
    const page = await context.newPage()
    const restored = await recordRestored(page, PRIVATE)
    await page.goto(`${base}/`)
    await openCoach(page)
    await expect(page.getByText(PRIVATE)).toBeVisible()

    await page.goto(`${base}/favicon.svg`)
    gate.person = null
    await page.evaluate(() => history.back())
    expect(await restored()).toEqual({ shown: false })
    await expect(page).toHaveURL(/\/__gate\/login\?next=/)
  } finally {
    await browser.close()
  }
})
