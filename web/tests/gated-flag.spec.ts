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

/* Whose data the browser holds, and who it is wiped for: gated-person.spec.ts. */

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
