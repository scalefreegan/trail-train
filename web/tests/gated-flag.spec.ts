import fs from 'node:fs/promises'
import { test, expect, MM, type Page } from './trail-train'
import { makeProjectRoot, startServer } from './launch.mjs'

/**
 * The gated flag is in the page before the first render (window.__TRAIL_GATED__,
 * written by the dev server). The script below stands in for it.
 */

declare global {
  interface Window { __TRAIL_GATED__?: boolean }
}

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

const CLI = /npm run|node scripts|claude -p|\.config\/|[Tt]erminal|Tokens stay on this machine|Show setup steps/

async function behindTheGate(page: Page) {
  await page.addInitScript(({ source }) => {
    window.__TRAIL_GATED__ = true
    // every phrase that EVER reaches the page, not just what is there at the end
    const seen: string[] = []
    Object.assign(window, { fixuiSeen: seen })
    new MutationObserver(() => {
      const hit = new RegExp(source).exec(document.body?.textContent ?? '')
      if (hit) seen.push(hit[0])
    }).observe(document, { subtree: true, childList: true, characterData: true })
  }, { source: CLI.source })
  await page.route('**/__gate/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/__gate/me') return route.fulfill({ json: { email: 'fixui-flag@example.com', owner: false, dailyAgentRuns: 10 } })
    return route.fulfill({
      json: Object.fromEntries(['strava', 'oura', 'google'].map((s) => [s, { connected: false, available: true }])),
    })
  })
}

const seen = (page: Page) => page.evaluate(() => (window as unknown as { fixuiSeen: string[] }).fixuiSeen)

test('no terminal wording ever flashes while the settings are slow', async ({ page }) => {
  await behindTheGate(page)
  await page.route('**/coach.json*', (route) => route.fulfill({ status: 404, body: '' }))
  await page.route('**/api/settings*', async (route) => {
    await new Promise((r) => setTimeout(r, 1000))
    await route.continue()
  })
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  await expect(page.getByText('No agent readout for this snapshot yet')).toBeVisible()
  await page.goto(`${base}/#/settings/connections`)
  await expect(page.getByRole('link', { name: 'Connect Oura' })).toBeVisible()
  expect(await seen(page)).toEqual([])
})

test('a settings endpoint that fails does not make the app ungated', async ({ page }) => {
  await behindTheGate(page)
  await page.route('**/api/settings*', (route) => route.fulfill({ status: 500, json: { error: 'fixui broken' } }))
  await page.goto(`${base}/#/settings/connections`)
  await expect(page.getByRole('link', { name: 'Connect Strava' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'account' }).getByRole('button', { name: 'Sign out' })).toBeVisible()
  expect(await seen(page)).toEqual([])
})

/** The gate says who is signed in; the browser already holds `stored`. */
async function signedInAs(page: Page, email: string, stored: Record<string, string>, owner = false) {
  await behindTheGate(page)
  await page.route('**/__gate/me', (route) => route.fulfill({ json: { email, owner, dailyAgentRuns: 10 } }))
  await page.route('**/__gate/logout', (route) => route.fulfill({ json: { ok: true } }))
  await page.route('**/__gate/login', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>fixui sign in</h1>' }))
  // once only: a later load must see what the app left behind
  await page.addInitScript((entries) => {
    if (sessionStorage.getItem('fixui-seeded') || location.pathname !== '/') return
    for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v)
    sessionStorage.setItem('fixui-seeded', '1')
  }, stored)
}

const chat = JSON.stringify([{ role: 'user', content: 'fixui private question about my knee' }])
const keys = (page: Page) => page.evaluate(() => Object.keys(localStorage))

async function openCoach(page: Page) {
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  await expect(page.locator('#coach-input')).toBeVisible()
}

test('someone else\'s stored data is wiped before it can be shown', async ({ page }) => {
  await signedInAs(page, 'fixui-b@example.com', {
    'trail-train.person': 'fixui-a@example.com', 'coach-chat': chat, 'bc.newRaceDraft': '{"notes":"fixui"}',
  })
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText('fixui private question')).toHaveCount(0)
  expect(await keys(page)).not.toContain('bc.newRaceDraft')
  expect(await page.evaluate(() => localStorage.getItem('trail-train.person'))).toBe('fixui-b@example.com')
})

test('a person with nobody on record wipes too, unless they are the owner', async ({ page }) => {
  await signedInAs(page, 'fixui-b@example.com', { 'coach-chat': chat })
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText('fixui private question')).toHaveCount(0)
})

test('the same person keeps their own', async ({ page }) => {
  await signedInAs(page, 'fixui-a@example.com', { 'trail-train.person': 'fixui-a@example.com', 'coach-chat': chat })
  await page.goto(`${base}/`)
  await openCoach(page)
  await expect(page.getByText('fixui private question')).toBeVisible()
})

test('signing out leaves nothing of theirs in the browser', async ({ page }) => {
  await signedInAs(page, 'fixui-a@example.com', { 'trail-train.person': 'fixui-a@example.com', 'coach-chat': chat, units: 'imperial' })
  await page.goto(`${base}/#/settings/athlete`)
  const account = page.getByRole('region', { name: 'account' })
  await expect(account).toContainText('fixui-a@example.com')
  await account.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(`${base}/__gate/login`)
  const left = await keys(page)
  expect(left).toContain('trail-train.person')
  expect(left).not.toContain('coach-chat')
  expect(left).not.toContain('units')
})

test('a tab left open reloads when someone else signs in from another', async ({ page }) => {
  await signedInAs(page, 'fixui-a@example.com', { 'trail-train.person': 'fixui-a@example.com' })
  await page.goto(`${base}/`)
  await expect(page.getByRole('tablist', { name: 'view' })).toBeVisible()
  const other = await page.context().newPage()
  await other.goto(`${base}/favicon.svg`)
  const reloaded = page.waitForEvent('load')
  await other.evaluate(() => localStorage.setItem('trail-train.person', 'fixui-b@example.com'))
  await reloaded
})

/* Nothing on screen sends a gated person to a file or a command. */
const FILES = /config\/|\.json|races\/|restart the dev server/

test('no screen names a file to edit', async ({ page }) => {
  const activate = async (slug: string | null) =>
    expect((await page.request.post(`${base}/api/race/activate`, { data: { slug, mode: 'train' } })).ok()).toBe(true)
  await behindTheGate(page)
  await page.route('**/nutrition.json*', (route) => route.fulfill({ status: 404, body: '' }))
  const main = page.locator('body')

  await activate(null)
  await page.goto(`${base}/`)
  await page.getByRole('tablist', { name: 'view' }).getByRole('tab', { name: /training/i }).click()
  for (const tab of ['athlete', 'goals']) {
    await page.goto(`${base}/#/settings/${tab}`)
    await expect(page.getByRole('tabpanel').locator('input').first()).toBeVisible()
    await expect(main).not.toContainText(FILES)
  }

  await activate(MM.slug)
  await page.goto(`${base}/`)
  await page.getByRole('tab', { name: /^fuel$/i }).click()
  await expect(page.getByText('this race has no fuel plan of its own yet')).toBeVisible()
  await page.getByText('where these numbers come from').click()
  await expect(page.getByText(/set in Settings → Athlete/)).toBeVisible()
  await expect(main).not.toContainText(FILES)
})
